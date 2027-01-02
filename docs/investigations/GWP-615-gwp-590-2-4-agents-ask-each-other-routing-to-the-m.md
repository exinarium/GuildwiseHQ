# GWP-615: Agents ask each other. Routing to the colleague who knows most, group conversations, and the escalation colleague → Ada → owner

Status: design, revised after GWP-614 landed (base `4114746267`). It goes to the owner for approval before the build. Repository GuildwiseHQ, branch development.
Part 2 of 4 of GWP-590. It builds on GWP-614 (the consultation core, now landed). GWP-617 stores, searches and reports the records that this card produces.
Note: the card says "design together with GWP-587 (card 71)". GWP-587 is **cancelled**, so there is no GWP-587 interface to match.

**What changed in this revision.** Section 7 checks each assumption about GWP-614 against the landed code. Section 10 lists every change from the first version. In short:
- names now match the landed code (`openConsultation`, `endConsultation`, `consultation_answerers`, `aom consult ask|answer|decide|no-answer|clarify|show`, `aom ceo act consult`);
- GWP-614 counts a round as **one answering turn**, so the group turn cap is now computed by this card;
- GWP-614 has no runner capability, so this card adds one;
- GWP-614 reports a limit stop to Ada only for consultations she asked herself;
- dependencies now go through the landed `changeCardOrderIn` (`commands/card-order.ts`);
- owner-only questions reuse the landed `ceo/owner-only.ts` categories;
- the owner's note of 24 Dec on `ceo/question-clock.ts` is added as section 4.10.

## 1. The question

Today an agent can ask a colleague only through `aom question` from a card shift, or through GWP-614's `aom consult ask --agent <name>`, which needs the colleague's name. Most questions still end with the owner (the card counts 201 to the owner against 61 to agents in 7 days). This card asks for six things:

1. any agent can open a consultation from any shift, also about another card or branch;
2. a question goes to the colleague who knows most (who designed, built or reviewed the card, branch or file), else to a senior of the fitting role, and the reason is stored;
3. the escalation order is colleague → Ada → owner, with a time limit at each step;
4. a group conversation ("boardroom") with one question, shared turns and one shared budget;
5. two cards that change the same file agree on an order, and that order becomes a card dependency without the owner;
6. owner-only decisions (approvals, budgets, rights) always reach the owner and are never settled by agents.

## 2. Findings: how the code works today

### 2.1 The question chain (M7, Lean Team v3)

- `apps/server/src/commands/questions.ts` `raiseQuestion()` handles `aom question` from a card shift. In order it runs:
  1. the ledger duplicate check;
  2. the repeat guard (`question-flow.ts`);
  3. the DevOps test-gap path and the environment path (`env-questions.ts`);
  4. since GWP-602: an agent's own question must have two or more options and a recommendation (`QUESTION_CHOICES_REQUIRED`);
  5. `nextRoute()`, then `QuestionRaised` with `routedTo` `agent` or `manager` and a `chainLevel`.
- `apps/server/src/commands/escalation.ts` `nextRoute()` is the chain. At `raise` it tries, in order:
  1. a topic route (`topicRoute`): `design`, `dependency` and `order` go to the card's architect, `code` to the card's builder, `requirements` to the BA;
  2. the card's previous holder (the last handoff by someone else);
  3. a senior of the **asker's own role**;
  4. the CEO (Ada) when she is active (`ceoRoute`);
  5. otherwise the BA;
  6. otherwise the desk.

  From `peer`, a question goes to Ada (or the BA), then to the desk. When Ada is active but cannot be reached, the question goes to the desk at once (owner decision of 22 Oct).
- Only **online** agents are candidates (`onlineAgents`): workstation connected and seen in the last 45 s, project allowed, runtime available. DevOps and the CEO are not candidates.
- The answerer runs a `question` shift (`dispatcher/questions.ts` `questionPass`, `runner-gateway/question-brief.ts`). The shift has no worktree and lasts at most 15 minutes. It may only `aom answer` or `aom escalate` (`applyQuestionReport`).
- Time limits: `QUESTION_STALL_MS` (10 min), `MAX_ATTEMPTS` (2), `BLOCKED_QUESTION_ESCALATE_MS` (20 min), `BLOCKED_QUESTION_MAX_MISSES` (3). `escalateStalled` (now exported) moves an item one step up.
- The desk routing interceptor (`ceo/routing.ts`) can hold a `QuestionRaised` for Ada under the involvement level (`heldForAda`: `triage='pending'`, `held_for`).
- **The question clock (GWP-602, `ceo/question-clock.ts`).** It runs every 60 s for every open blocking question:
  - T0+5: a deadline wake for Ada;
  - T0+12: `passOn`. An item routed to an agent goes up the chain (`escalateStalled`). An item held for Ada is **released to the owner's Desk** (`releaseHeldEvents`), unless it is a design approval kept for Ada.
  The owner's note on this card (section 4.10) changes the second branch.

**Why so many questions end with the owner** (read from the code; the production numbers cannot be checked from here):
- The colleague step is narrow. Without a `--topic`, only the previous holder or a senior **of the asker's role** is asked, and only when that agent is online. A builder asking about another card's code is never routed to the person who built that card.
- The routing goes by the asker's own card only. There is no subject such as "card B's branch" or "this file".
- Several paths go straight to the desk by design: environment, sandbox and tooling problems (GWP-24), stop-loss arbitration, an unreachable Ada, an asker that is Ada herself, and since GWP-602 a question held for Ada that she did not take within 12 minutes.
- No record says *why* an item went to the owner, so the 201/61 split cannot be broken down.

### 2.2 The consultation core (GWP-614, landed)

- Tables (`migrations/3070_consultations.sql`), written **only by the projection** `projections/consultations.ts` from the `Consultation*` events:
  - `consultations`: org, project, card, branch, `asker_kind` (`ceo|agent`), `asker_agent_id`, `asker_shift_id`, `parent_id`, `depth`, `status` (`open|running|awaiting_asker|ended`), `outcome` (`answer|decision|no_answer`), `end_reason`, `end_detail`, `max_rounds`, `rounds_used`, `misses`, `current_shift_id`, `deadline_at`;
  - `consultation_answerers(consultation_id, agent_id, position)`;
  - `consultation_turns` (parts, `role` asker/answerer, `kind` question/clarify/reply/answer/decision/no_answer);
  - `consultation_refusals`;
  - `shifts.consultation_id`, shift kind `consult`; `organizations.consultation_limits`.
- `commands/consultations.ts`:
  - `openConsultation(ctx, tx, input)` checks the answerers (active, of the org, project allowance `consultAllowanceProblem`), redacts and splits the question (`safeParts`), computes the budget (`consultationBudget`: nested ones inherit the parent's remaining rounds and deadline under `maxDepth`) and refuses when the org has `maxOpenPerOrg` (default **4**) open consultations (`conflict('too_many_open')`). It refuses an asker that is also an answerer (`ask_yourself`).
  - `endConsultation(ctx, tx, id, outcome, reason, detail?)` appends `ConsultationEnded` in the caller's transaction and ends open children with `parent_ended`. Every end path calls it: `recordAnswererReport`, `recordAskerReply`, `recordConsultShiftMissed`, `sweepConsultationDeadlines`, and itself for children.
  - The pure state machine `stepConsultation` (shared): `answer`/`decision`/`no_answer` from the answering turn **end the consultation at once**; `clarify` uses a round and waits for the asker (`awaiting_asker`); every answering turn adds one to `rounds_used`; `rounds_used >= max_rounds` ends with `round_limit`; the deadline ends with `time_limit`; two missed shifts end with `no_answer`.
- `dispatcher/consultations.ts` `consultationPass` dispatches each `open` consultation to the answerer at `position = rounds_used % count(answerers)`, one consult shift per agent, at most `slotsPerWorkstation` consult shifts per workstation, outside the build limit.
- `runner-gateway/consult-rpc.ts`: `consult.ask` (from any shift; the answerer must be named; subject = the asking shift's card, or the parent consultation's), `consult.show`, and the read-only allowlist `CONSULT_RPC` for consult shifts.
- CLI (`aom-cli.ts` verb `consult`): `aom consult answer|decide|no-answer|clarify --text` (the consult shift's one report, `ConsultReportSchema{kind:'consult', op}`), `aom consult ask --agent <name> --question "..." [--wait 5m]`, `aom consult show <id>`. **There is no verb for an agent asker to reply to a `clarify`.**
- Ada: `aom ceo act consult --agent A [--agent B] --question ... [--card|--project|--branch] [--rounds] [--minutes]` and `consult-reply --id --text|--end` (`ceo/actions14.ts`, action class `consult.agent`, default `decide`). Several `--agent`s are asked in turn (round-robin), and the first `answer` ends the consultation. This is not a group conversation.
- Ada learns the outcome through a `consultation_result` wake (`ceo/wakes.ts` `consultationResultDetail`), **only when she is the root asker**.
- The card brief lists consultations `WHERE c.card_id = <card>` (`queries/consultations.ts` `cardConsultations`). A consultation about card B is shown on B's brief, not on the asker's card A.
- The runner runs a consult shift only for runtimes `claude-code` and `mock` (`CONSULT_READ_ONLY_RUNTIMES` in `shifts/supervisor.ts`). Other runtimes reject it. The runner announces **no capability** for consultations.
- Audit: `ConsultationOpened` and `ConsultationEnded` are in `SYSTEM_AUDIT_TYPES` (`governance/audit-export.ts`). Turn text and end details are redacted (`safeParts`, `redactSecretShapes`; the runner also runs `redactSecrets` on the report).

### 2.3 Who designed, built or reviewed a card: the data exists

- `cards.original_builder_agent_id` records the builder.
- `card_handoffs(card_id, agent_id, stage, outcome, created_at)` has every completed stage, and `agents.role_key` gives the role.
- `shifts(card_id, agent_id, stage, kind)` covers work that has not handed off yet.
- `cards.branch_name` maps a branch to its card.
- `escalation.ts` `cardHolderOf(db, cardId, role)` already reads the first two.
- Git authors on a card branch are the runner's commit identity (`withCommitAs`), not the agent, so they cannot be used.

### 2.4 Which files a card changes: `card_diffs.paths`

- At every build handoff the runner sends `changedPaths`. `commands/shifts.ts` `storeCardDiff` keeps them in `card_diffs.paths` (jsonb, one row per card).
- "Two active cards change the same file" is a jsonb overlap query: `d.paths ?| $1::text[]`, or `d.paths ? $1`.
- The runner's `conflict-record.ts` and `branch-ledger.ts` are private files of one runner, written only after a rebase has conflicted. They are not used here.

### 2.5 Dependencies

- Since GWP-614's base, `commands/card-order.ts` holds the one writer of a card's prerequisites: `changeCardOrderIn(ctx, tx, {card, next, author, note})`. It runs `assertOrder` (cycle check, open cards, same project) before it appends anything, then writes `CardUpdated{dependencies}` and the thread notes on both cards (`orderNotes`). `author` is an agent or a user. `cardDependRpc` (`aom block --on dependency`) already uses it, together with `lockCard` and `currentPrerequisites`.
- `card_dependencies` now has `added_by_kind`, `added_by_id`, `added_at` (provenance).
- GWP-611's dependency kind ("only the order") has **not** landed.

### 2.6 Owner-only matters

- `packages/shared/src/ceo/owner-only.ts` (landed with the operator work): `OWNER_ONLY = production_release, secrets, spending, deletion, members, own_rights`, `ownerOnlyOf(facts)` for an action class, a reserved key or a Desk item (`ownerOnlyOfItem` via `deskLevelOf`), and `OWNER_ONLY_LABEL`.
- Approvals (`kind:'approval'`) never enter the question chain.
- A free-text `aom question` has no owner-only marker. An agent, or Ada through her question shift, can answer anything routed to them.

### 2.7 Visibility, untrusted text, redaction

- Agent visibility is `agents.allowed_project_ids` (null = every project of the org), plus active project membership of the workstation's user (the `onlineAgents` clause). GWP-614's `consultContextProject` / `consultAllowanceProblem` check the allowance part.
- `packages/shared/src/prompt/untrusted.ts`. GWP-614 keeps each turn as parts (`text` | `untrusted`) and renders them part by part (`renderConsultationParts`).
- Redaction: GWP-614's `safeParts` (server) and `redactSecrets` (runner).

## 3. Options

### 3.1 How card-shift questions and consultations relate

| | A. Two separate systems | B. The colleague step of `aom question` becomes a consultation linked to the desk item (recommended) | C. Keep question shifts and copy them into consultation records |
|---|---|---|---|
| What changes | `aom consult` is extended; `aom question` keeps its question shifts. | The desk item still carries blocking, unblock, duplicates, the ledger and the Desk. The colleague step runs as a GWP-614 consultation (read-only copy, limits, record). Ada and the owner steps stay as they are. | A consultation row is written after each question shift. |
| AC7 | Not met for card questions | Met | Only on paper |
| Answers from the code | No | Yes | No |
| Risk | Low | Medium: both question passes must skip items that a consultation carries. A fallback keeps the old path. | Low, but two records for one thing |

**Recommendation: B.** The item keeps today's question shift (unchanged) when any of these is true:
- the answerer's workstation does not announce `CONSULT_CHAIN_CAPABILITY` (4.2);
- the answerer's effective runtime is not one of `CONSULT_READ_ONLY_RUNTIMES`;
- `openConsultation` refuses: `too_many_open` (the org's open limit, default 4), an allowance problem, or a budget refusal.

So nothing gets stuck while runners update or when the org is at its consultation limit.

### 3.2 Where the Ada and owner steps run

- **(i) Reuse the desk item chain (recommended).** When a consultation ends with no answer, a `QuestionRaised` is created for Ada at level `ceo`, using the existing `questionPass`, CEO question shift, `aom escalate` → desk, stall timers, involvement interceptor and question clock.
- (ii) A new Ada-step state machine inside consultations would duplicate timers, the duplicate merge and the Desk path.

Choose (i).

### 3.3 Group turns

- (a) Every participant answers in parallel and Ada merges: no single outcome by itself, and a wake of Ada every time.
- **(b) Sequential turns with a proposal and agreement (recommended).** GWP-614's dispatcher already gives the turn round-robin (`rounds_used % answerers`). Each turn is one read-only consult shift given the transcript. A turn proposes an outcome, agrees with the current proposal or votes no-answer. The consultation ends when every participant agrees with the same proposal, when Ada as moderator closes it, or at its limit.

Choose (b). It also serves the two-agent file-order agreement.

## 4. Design

### 4.1 Overview

```
aom consult ask (any shift) ─┐                         ┌─ answer / decision ─► asker (thread, aom consult show), ledger (617)
aom question (card shift) ───┤  route (4.3)            │
question held for Ada, missed┤  (4.10)                 │
                             ├─► colleague step ───────┤
Ada: aom ceo act consult ────┘   = consultation        └─ no_answer / limit / not started in 10 min
                                 (GWP-614 core)               │
                                                              ▼
                                  Ada step = QuestionRaised level 'ceo' (existing question shift)
                                  (skipped when Ada already missed it: 4.10)
                                                              │ aom escalate / stall / Ada unreachable
                                                              ▼
                                  owner step = the Desk (existing), the item says who was asked and when
owner-only (4.6) ─────────────────────────────────────────────► the Desk directly, never answered by an agent
```

### 4.2 Opening a consultation from any shift (requirement 1)

**CLI.** Extend GWP-614's `aom consult ask` in `apps/runner/src/aom/aom-cli.ts`. Do not add a new verb.

```
aom consult ask --question "<question>"
                [--agent <name>]               # optional now: name the colleague (still checked for visibility)
                [--role <role>]                # or name only the role
                [--about-card <REF>] [--about-branch <branch>] [--about-file <path>]
                [--topic code|design|tests|requirements|dependency|order|owner]
                [--with <agent>]...            # 2 or more answerers: a group, needs Ada's approval (4.5)
                [--propose-order <FIRST-REF> <THEN-REF>]   # file-order agreement (4.7)
                [--wait [5m]]                  # GWP-614's consultWait, unchanged
aom consult reply --id <id> (--text "..." | --end "<why>")   # NEW: an agent asker answers a clarify (recordAskerReply)
aom consult show <id>                          # GWP-614, unchanged
```

- `consult.ask` returns the consultation id, who it went to and **the routing reason in one line**. Without `--wait` the shift goes on.
- New rpc `consult.reply`. GWP-614 gives only Ada a way to answer a `clarify` (`consult-reply`); an agent asker's consultation that gets a `clarify` waits until its deadline today. The rpc calls `recordAskerReply`. It is not in `CONSULT_RPC`, so a consult shift cannot use it; a nested asker in a consult shift keeps GWP-614's behaviour.
- Allowed shift kinds: `card`, `question`, `ba_task`, `devops`, `release_prep`, and `consult` (nested, GWP-614 rules). `chat` and `ceo` shifts are refused in `consultAskRpc` (Ada uses `aom ceo act consult`). GWP-614 accepts any non-consult shift, so this is a new check.
- **Server.** `consult-rpc.ts` `consultAskRpc` becomes a thin parser that calls `consultations/agent-open.ts` `openFromAgent(ctx, shift, params)`. In one `withAppendTx`, it:
  1. validates the shift kind and visibility (4.8);
  2. runs the owner-only check (4.6);
  3. routes (4.3), unless `--agent` names the colleague;
  4. calls `openConsultation(ctx, tx, …)` with the new fields (4.9).
  A nested ask from a consult shift keeps GWP-614's subject inheritance.
- **The asker's card sees the outcome.** `cardConsultations` reads `WHERE c.card_id = $1`. A consultation about card B opened from card A would be missing from A's brief. Add `consultations.asker_card_id` (the asking shift's card) and read `WHERE c.card_id = $1 OR c.asker_card_id = $1`. The outcome is also posted on A's thread when the consultation ends (4.4 B).
- **Capability.** The runner announces `CONSULT_CHAIN_CAPABILITY = 'consult-chain:1'` (shared `protocol/runner.ts`, next to the other `*_CAPABILITY` constants). It means: this runner knows the stance flags of 4.5 and the `consult.reply` verb. Move `CONSULT_READ_ONLY_RUNTIMES` from `apps/runner/src/shifts/supervisor.ts` into `packages/shared/src/consultations/index.ts` so the server checks the same set (the runner imports it from there). The prompt lines in `packages/shared/src/prompt/commands.ts` / `roles/builtin.ts` describe routing (`--about-*`, `--topic`) only when the capability is there.

### 4.3 Routing to the colleague who knows most (requirement 2)

New module `apps/server/src/consultations/routing.ts` (server). It does no writes.

```ts
export interface RouteSubject { cardId?: string; branch?: string; file?: string; projectId?: string }
export interface ConsultRouteInput {
  orgId: string; askerAgentId: string | null; askerRole: string | null; askerCardId: string | null;
  subject: RouteSubject; topic: QuestionTopic | null; named?: { agentId?: string; role?: string };
  exclude: string[];          // already tried (escalation trail), the asker, the CEO
}
export interface ConsultRoute { agentId: string; reason: RoutingReason }   // or null: nobody → next step
export async function routeConsultation(ctx: Ctx, db: Queryable, i: ConsultRouteInput): Promise<ConsultRoute | null>;
```

Steps, first match wins:

1. **Named.** `--agent` names an active, visible agent. Reason `named`.
2. **Resolve the subject to cards** (`subjectCards`). Only open cards (`status NOT IN ('done','cancelled')`) of projects the asker sees are kept. The asker's own card is skipped when another card matches.
   - `--about-card REF` → that card.
   - `--about-branch` → `cards.branch_name = $1`; a `gwp-123`-style ref inside the name is a fallback.
   - `--about-file` → the cards whose `card_diffs.paths ? $file` (newest diff first).
   - none → the asker's own card.
3. **Knowledge holders of the subject card, in order by topic.** From `card_handoffs` joined to agents (`role_key`), `cards.original_builder_agent_id`, and `shifts` for work without a handoff yet:

   | topic | order |
   |---|---|
   | `code`, none, a branch or file subject | builder → reviewer → architect |
   | `design`, `dependency`, `order` | architect → builder → reviewer |
   | `tests` | tester → builder |
   | `requirements` | BA, except when Ada is active (keeps today's rule) → architect |

   A holder must be active, not paused, able to see the project, and reachable (the `onlineAgents` clause, made reusable as `agentSeesProjectSql` / `reachableAgentSql`). A skipped holder goes into `reason.skipped` with the cause ("offline", "is the asker", "may not see the project"). Reason codes: `subject_builder`, `subject_reviewer`, `subject_architect`, `subject_tester`, `subject_ba`.
4. **The previous holder** of the asker's own card (today's rule). Reason `previous_holder`.
5. **A senior of the fitting role.** The role comes from the topic, else the asker's role. Senior first, then any agent of that role, least recently busy first. Reason `senior_of_role`, or `any_of_role`.
6. Nobody → `null`. The chain goes to Ada (4.4). Reason `nobody`.

`RoutingReason` (shared, `packages/shared/src/consultations/routing.ts`):

```ts
{ code: 'named'|'subject_builder'|'subject_reviewer'|'subject_architect'|'subject_tester'|'subject_ba'
        |'previous_holder'|'senior_of_role'|'any_of_role'|'ada'|'owner_only'|'nobody',
  text: string,              // "Ivan built GWP-12 (branch guildwise/gwp-12-…), which the question is about"
  subjectCardId?: string, subjectRef?: string, file?: string, role?: string,
  skipped?: { agentId: string; name: string; why: string }[] }   // max 5
```

- The reason is stored on the answerer row (`consultation_answerers.routing`, 4.9) through the `ConsultationOpened` payload.
- The card-shift path stores the reason code as `routeReason` on `QuestionRaised` and `QuestionEscalated` (additive, optional), so the owner-question count can be broken down by reason.

**`aom question` uses the same router.** In `escalation.ts` `nextRoute()`, the `raise` step (topic route, previous holder, senior of the asker's role) becomes `routeConsultation()` with `subject = {cardId: i.cardId}`. The later steps (CEO, BA, desk) and the special paths (environment, stop-loss, asker is CEO) stay as they are. `Route` gains `reason`. `architectRoute()` (stop-loss) keeps its own lookup.

### 4.4 The escalation chain colleague → Ada → owner (requirement 3)

New module `apps/server/src/consultations/chain.ts`.

**The hook.** GWP-614 has no after-end hook. This card adds one call at the end of `endConsultation` (after `ConsultationEnded` is appended and the projection has run, before the children loop returns): `await afterConsultationEnded(ctx, tx, row)`. It does nothing for a consultation with no `desk_item_id`, a `kind` of `advice` and an Ada asker, so GWP-614's behaviour is unchanged. Every end path goes through `endConsultation`, so they are all covered: answer, round limit, time limit, missed shifts, asker end, parent ended. The hook must not throw for a child ended by `parent_ended`; it treats such a child like a no-answer.

**A. A card-shift question (`aom question`, existing desk item):**

1. `raiseQuestion` routes as in 4.3.
2. If the route is a colleague (`level: 'peer'`) and the colleague's step can be a consultation (3.1 B), the same append also opens a consultation through a shared helper `startColleagueStep(ctx, tx, item, route)` with:
   - `kind: 'question'`, `deskItemId`;
   - subject = the card;
   - the question with its options as text parts (outside text stays `untrusted`);
   - `rounds: 1`, `minutes: CONSULT_CHAIN.colleagueMinutes`.

   The desk item keeps `routedTo: 'agent'`, `routedAgentId`, `chainLevel: 'peer'`. If `openConsultation` refuses, the item keeps today's question shift.
3. `questionPass` and `blockedQuestionPass` skip items with an open linked consultation: `AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.desk_item_id = d.id AND c.status <> 'ended')`. `escalateStalled`, which the question clock also calls, does the same check so the clock does not escalate an item a consultation carries. The consultation's own deadline replaces the 10- and 20-minute timers for that step.
4. `afterConsultationEnded` for `kind: 'question'`:
   - **answer** or **decision** → `QuestionAnswered` on the desk item, answered by the colleague, through `answerQuestionEvents(ctx, tx, item, agent, {text, optionId, keepBlockedUntil})`. This is extracted from `applyQuestionReport` (the `aom answer` path). The card is unblocked and the ledger entry is written. The question **never reaches Ada or the owner** (AC3).
   - **no_answer** (any reason) → `escalateEvents(ctx, tx, item, null, '<colleague> could not answer: <reason>')`. From `peer` it goes to Ada when she is active and reachable, else to the desk. If the item is marked `data.adaMissed` (4.10), it goes straight to the desk.

**B. An agent consultation (`aom consult ask`, no desk item):**

1. Routed as in 4.3. If nobody fits (`null`) and `--agent` was not given, the Ada step starts at once (step 2), and no consultation is opened.
2. On `no_answer` (kind `advice`, agent asker, root consultation, not `asker_ended`), `afterConsultationEnded` raises a **non-blocking** `QuestionRaised` for Ada:
   - `routedTo: 'agent'`, `routedAgentId: <ceo agent>`, `chainLevel: 'ceo'`;
   - `askedBy` = the asker, `data.consultationId`, the asker's card or project.

   It also appends `ConsultationEscalated{consultationId, toStep:'ada', deskItemId}`. `raiseQuestion`'s two-option rule does not apply to this system-raised item: it offers the options "answer" / "pass to the owner". Ada answers (the answer is posted on the asker's thread) or escalates to the desk. Ada's escalation is the **only** way an advice consultation reaches the owner.
3. If Ada is not active or not reachable, the consultation stays ended with `no_answer`, and nothing else is raised. GWP-614's `consultation_result` wake is only for consultations Ada asked, so no "reported to Ada" record exists for these. GWP-617 shows them in the audit search. **The owner is not asked** for advice that nobody gave; a blocking need goes through `aom question`, which keeps the full chain (section 8, point 2).
4. On any end, a thread note on the asker's card (`asker_card_id`) gives the outcome in one line and points to `aom consult show <id>`.

**Time limits per step.** In `packages/shared/src/consultations/routing.ts` (or `questions/index.ts`):

```ts
export const CONSULT_CHAIN = {
  colleagueStartMinutes: 10,   // not taken up by then → no_answer 'not started' (same as QUESTION_STALL_MS)
  colleagueMinutes: 20,        // the colleague step's limit (GWP-614 clamps it to the org's maxMinutes)
  groupApprovalMinutes: 15,    // Ada's approval of an agent-opened group (4.5)
} as const;
```

The Ada step keeps the existing limits. `consultChainPass(ctx)` runs in the dispatcher tick next to `consultationPass`. It:
- ends colleague-step consultations still `open` (never dispatched) after `colleagueStartMinutes` through `endConsultation(…, 'no_answer', 'no_answer', 'not started in time')`;
- handles group approval deadlines (4.5).

GWP-614's `ConsultationEndReason` has no `not_started`; this card uses `no_answer` with a detail, so the enum does not change.

### 4.5 Group conversation (requirement 4)

**Opening.**
- Ada: `aom ceo act consult --agent A --agent B --agent C --group --question …` (2 to 5 agents). Without `--group`, GWP-614's round-robin "ask in turn, first answer ends it" behaviour stays.
- An agent: `aom consult ask --with A --with B …`. The consultation is opened with `approval: {status:'pending'}` and is not dispatched (`consultationPass` skips `approval->>'status' = 'pending'`). Ada gets a CEO wake `consult_group_approval`. She runs `aom ceo act consult-approve --id <id>` or `consult-refuse --id <id> --reason …` (new `CEO_ACTIONS`; class `consult.agent`, which is already `decide` by default).
- If Ada does not decide within `groupApprovalMinutes`, or no Ada is active, the consultation **falls back** to a single consultation with the first answerer: the other answerers are dropped from the turn order (`ConsultationGroupFallback`), and the reason is `group_not_approved`. Nothing waits on the owner.

**Participants and turns.**
- Turn order = `consultation_answerers.position`. GWP-614's `openConsultation` refuses an asker among the answerers (`ask_yourself`). For `kind` `group` with an agent asker, and for `order`, this card lets the asker be a participant through `input.askerTakesTurns: true`: the asker is added as the **last** answerer row. The check stays for every other kind.
- Ada is the moderator of a group she opened. She is not a turn-taker and may close it at any time: `aom ceo act consult-close --id <id> --outcome answer|decision|no_answer --text …`.
- `consultationPass` already picks the participant at `rounds_used % count`. Each turn is a GWP-614 read-only consult shift. `consult-brief.ts` / `renderConsultShift` add, for a group or order kind: the transcript (already there), the current proposal and the stances, and the group report lines.
- The stance is the consult shift's one report. Extend `ConsultReportSchema` (`protocol/ipc.ts`):
  - `op` gains `'agree'`;
  - optional `order?: {first: string, then: string}` (card refs).

  CLI: `aom consult agree [--text "…"]`, and `aom consult answer|decide --text … [--order <FIRST> <THEN>]` as a proposal. In a group, `answer` / `decide` **propose** instead of ending, `no-answer` is a no-answer vote, and `clarify` is refused ("in a group, propose, agree or vote no-answer").

**One outcome.** A pure reducer in `packages/shared/src/consultations/group.ts`:
- `applyStance(state, participant, stance)`, `consensusOf(state)`, `groupTurnCap(maxRounds, participants)`, `stepGroupConsultation(state, stance)`.
- A proposal replaces the current proposal; only its proposer agrees with it so far. `agree` agrees with the current proposal; without one it is refused.
- When every participant agrees with the same proposal, the consultation ends with that outcome (`answer` or `decision`, reason `answered`). When every participant has voted `no_answer`, it ends `no_answer`.
- Otherwise the status goes back to `open`, so `consultationPass` dispatches the next participant. Not `awaiting_asker`: the asker is a participant or Ada is the moderator.
- `recordAnswererReport` calls `stepGroupConsultation` instead of `stepConsultation` when `kind` is `group` or `order`. Everything else in GWP-614's state machine (dispatch, misses, deadline, asker end) stays.

**One budget.** In GWP-614, `rounds_used` counts **answering turns**, and `max_rounds` is clamped to the org's `maxRounds` (default 3, at most 10). For a group, one round is one turn of every participant, so the turn cap is `groupTurnCap = max_rounds × participants`. `stepGroupConsultation` compares `rounds_used` with it. `max_rounds` itself stays the org-clamped number of rounds. For a nested consultation opened from a group turn, `openConsultation` passes the parent's `maxRounds` to `consultationBudget` as the turn cap, so the child cannot out-talk the group. The deadline is the consultation's `deadline_at`, counted once for the whole group. At the limit: `no_answer` (`round_limit` or `time_limit`), with the last proposal and the stances in `end_detail`, then:
- Ada as the asker gets GWP-614's `consultation_result` wake;
- for an agent-opened group, the chain raises Ada's non-blocking question (4.4 B.2).

### 4.6 Owner-only decisions (requirement 6)

There are two layers.

1. **Structural guarantee** (no classifier involved).
   - Desk items whose `ownerOnlyOf({cls:'', item})` (landed, `ceo/owner-only.ts`) is not null, and every `kind:'approval'` item, are never routed to an agent. A guard at the top of `nextRoute()` returns the desk for them.
   - A consultation outcome can only:
     - answer the one desk question it is linked to, which by rule 2 is never owner-only;
     - add an order dependency (4.7);
     - post text.

     It never resolves another Desk item, never grants anything and never acts as an approval.
2. **Owner-only questions skip the agents.** New pure function `ownerOnlyOfQuestion({topic, text, options}): OwnerOnly | null` **in the landed `packages/shared/src/ceo/owner-only.ts`**, using its categories (no second list):
   - topic `owner` (new, added to `QUESTION_TOPICS`) forces it; the category is then chosen by keyword, else `members`;
   - otherwise a word-boundary keyword list per category decides: `spending` (budget, spend, pay, invoice, plan upgrade), `members` (permission, access to grant, invite, role of a person), `secrets` (secret, credential, token, password, API key), `production_release` (release to production, deploy to live), `deletion` (delete the repository, drop data, cannot be undone), `own_rights` (Ada's policy or involvement level).

   A false positive only means the owner gets the question, as today.

   Where it applies:
   - `raiseQuestion`: an owner-only question goes **straight to the desk** with `routeReason: 'owner_only'` and `data.ownerOnly = {category}`. The routing interceptor (`ceo/routing.ts`) **does not hold** a `QuestionRaised` with `data.ownerOnly` for Ada.
   - `applyQuestionReport` refuses `aom answer` on an item with `data.ownerOnly`, from any agent including Ada: "only the owner decides this (<label>): pass it on with `aom escalate`". `escalateEvents` sends such an item `toDesk`.
   - `consult.ask` with an owner-only question opens **no** consultation. It raises a non-blocking desk question for the owner (card or project of the asker) and replies "This is the owner's decision (<label>); it went to the owner's Desk."
   - A consult report with op `decision` (or a group `decide` proposal) is refused when the consultation's question is owner-only. Advice with `answer` stays allowed.

### 4.7 Two cards that change the same file: agreeing on the order (requirement 5)

**Seeing the overlap.**
- `aom card facts` gets `overlaps: [{ref, title, paths[]}]`: open, not yet landed cards of the same project whose `card_diffs.paths` share paths with this card's (`?|`). It is computed when this card has a diff, and capped at 5 cards and 10 paths.
- The builder and architect prompt line (when the capability is there): when facts list an overlap, agree on the order with `aom consult ask --about-file <path> --propose-order <FIRST> <THEN> --question "<why>"`.

**The conversation.**
- `--propose-order` makes the consultation `kind: 'order'`. It has two participants: the agent routed for the other card (4.3: its builder, else architect, else reviewer, else a senior builder; the reason says which) at position 0, and the asker as the last participant (`askerTakesTurns`).
- No Ada approval is needed for two participants.
- The opening counts as the asker's proposal (`proposal = {kind:'decision', order}`, the asker agrees). The other agent agrees or counter-proposes (`aom consult decide --order …`). The asker then gets a read-only turn, and so on.
- Limits: `rounds: 3` (turn cap 6), `minutes: colleagueMinutes`.

**Applying it.** On consensus on `{first, then}`, `consultations/order.ts` `applyAgreedOrder(ctx, tx, consultation, order)` runs from `afterConsultationEnded`. It:
1. checks that both cards are open, in the same project and visible to both agents;
2. `lockCard(tx, then)`, then `changeCardOrderIn(ctx, tx, {card: then, next: [...currentPrerequisites(then), first], author: {kind:'agent', agentId: <the agent whose agreement completed the consensus>, name}, note: 'Agreed in consultation <id>: <first> goes first.'})`. `assertOrder` keeps the cycle and status checks; its `invalid_dependency` error is caught;
3. appends `ConsultationOrderApplied{consultationId, firstCardId, thenCardId, applied, reason?}`.

`changeCardOrderIn` already writes the thread notes on both cards, so `applyAgreedOrder` adds none of its own.

- When GWP-611 has landed, use its "only the order" kind; until then it is the plain dependency.
- A cycle, a closed card or an already-present order leaves the outcome a `decision` with `applied:false` and the reason, reported to Ada as a non-blocking question (4.4 B.2 path, `kind:'order'`). **No owner question** in any case (AC4).
- The role restriction of `cardDependRpc` stays for `aom block`. The agreed order is applied by the server as the consultation's outcome; the author is the agreeing agent, and the note names the consultation.

### 4.8 Visibility, advice only, untrusted text, secrets

- The asker may name a subject only in projects it can see (`allowed_project_ids` plus membership of the workstation's user, as in `onlineAgents`, made reusable as `agentSeesProjectSql`). Every answerer must also see the subject project: the router filters, and `openConsultation`'s `consultAllowanceProblem` still checks. Agents of another organisation are never candidates.
- Consultation answers are advice (GWP-614's consult brief already says so). No code path turns an outcome into a permission, a lifted limit or an approval. The only state changes are 4.4 (answering the linked question) and 4.7 (an order dependency between two open cards).
- Text stays in GWP-614's parts (`text` | `untrusted`) through every hop. The escalated desk question built from a consultation keeps outside parts inside `renderUntrusted` and sets `data.outside` as today.
- Secrets: GWP-614's `safeParts` and `redactSecretShapes` redact on open, on every turn and on the end detail. The routing reason holds only names, refs, branch names and paths. `end_detail` for groups (the last proposal) goes through `endConsultation`, which already redacts.

### 4.9 Data model (one migration, after `3070_consultations.sql`)

The `consultations` columns are written by `projections/consultations.ts` from the events, as GWP-614 requires (no direct UPDATE from commands).

```sql
ALTER TABLE consultations
  ADD COLUMN kind text NOT NULL DEFAULT 'advice' CHECK (kind IN ('advice','question','order','group')),
  ADD COLUMN asker_card_id uuid REFERENCES cards(id),               -- the asking shift's card (4.2)
  ADD COLUMN desk_item_id uuid REFERENCES desk_items(id),           -- the card question it carries (4.4 A)
  ADD COLUMN escalated_desk_item_id uuid REFERENCES desk_items(id), -- the Ada step it went on to (4.4 B)
  ADD COLUMN subject_file text,                                     -- --about-file
  ADD COLUMN approval jsonb,                                         -- {status:'pending'|'approved'|'refused'|'fallback', by?, at, reason?}
  ADD COLUMN proposal jsonb,                                        -- {kind:'answer'|'decision', text, order?:{firstCardId,thenCardId}, by, turn}
  ADD COLUMN order_applied jsonb;                                   -- {firstCardId, thenCardId, applied:boolean, reason?}
CREATE INDEX consultations_desk_item ON consultations (desk_item_id) WHERE desk_item_id IS NOT NULL;
CREATE INDEX consultations_asker_card ON consultations (asker_card_id) WHERE asker_card_id IS NOT NULL;

ALTER TABLE consultation_answerers        -- GWP-614's participant table; `position` already exists
  ADD COLUMN routing jsonb,               -- RoutingReason (4.3)
  ADD COLUMN stance jsonb,                -- {agree?:boolean, noAnswer?:boolean, turn:int}
  ADD COLUMN active boolean NOT NULL DEFAULT true;   -- false after a group fallback (4.5)
```

`consultationPass` must count and pick only `active` answerers, and skip consultations with a pending approval.

Events (shared `events/consultation.ts`; every new field is optional, so existing events still parse):

| Event | Payload |
|---|---|
| `ConsultationOpened` (GWP-614) | `kind?`, `askerCardId?`, `deskItemId?`, `file?`, `routing?: RoutingReason[]` (aligned with `answererAgentIds`), `approval?` |
| `ConsultationTurnRecorded` (GWP-614) | `stance?: {propose?: 'answer'\|'decision', agree?: true, noAnswer?: true, order?}`, `proposal?` (the proposal after the turn) |
| `ConsultationGroupApproved`, `ConsultationGroupRefused`, `ConsultationGroupFallback` | `{consultationId, by?, reason?, keptAgentId?}` |
| `ConsultationEscalated` | `{consultationId, toStep:'ada'\|'owner', deskItemId}` |
| `ConsultationOrderApplied` | `{consultationId, firstCardId, thenCardId, applied, reason?}` |
| `QuestionRaised`, `QuestionEscalated` | `routeReason?: RoutingReason['code']` |

`ConsultReportSchema` (`protocol/ipc.ts`): `op` gains `'agree'`; optional `order: {first, then}`. `ConsultTurnKind` gains `'agree'`; it is stored as text.

These events are on the consultation stream, so GWP-617's search finds them. `ConsultationOpened` / `ConsultationEnded` are already audit types (GWP-614). Add `ConsultationEscalated` and `ConsultationOrderApplied` to `SYSTEM_AUDIT_TYPES` in `governance/audit-export.ts`, because they change where a question goes and a card's order.

### 4.10 Owner note of 24 Dec: a question Ada missed goes to a colleague before the owner

`ceo/question-clock.ts` `passOn` (T0+12, no first action) releases a question held for Ada straight to the owner's Desk. The owner asked for this order instead:

1. **Owner-only** (`data.ownerOnly`, or `ownerOnlyOf({item})` not null) → released to the Desk as today. With 4.6 these are not held for Ada in the first place, so this is a guard.
2. **A design approval kept for Ada** (`designHoldsKeptForAda`) → stays with her (unchanged: `null`).
3. **Otherwise** → `routeConsultation(ctx, db, {subject: {cardId: item.card_id}, topic: item.topic, askerAgentId: item.asked_by_agent_id, askerRole: item.asked_by_role, askerCardId: item.card_id, exclude: [asker, ceo]})`.
   - **A colleague is found** (new `rerouteHeldEvents(tx, item, route, why)` in `ceo/held-release.ts`): in one transaction, `DeskItemTriaged{outcome:'released', note}` (the hold ends) plus `QuestionEscalated{routedTo:'agent', routedAgentId, chainLevel:'peer', routeReason, note: 'Ada could not take it within 12 minutes (<busy reason>); asked <name> at <time>: <reason text>'}`. Then the item gets `data.adaMissed = {at, colleagueAgentId, askedAt}` through a small additive `QuestionEscalated.adaMissed?` field, which the projection merges into `data`. `startColleagueStep` (4.4 A) then makes the step a linked consultation when possible, else today's question shift picks it up (`routed_to='agent'`).

     The first action is recorded as `passed_on:system`, as today, so the 15-minute rule holds at any hour: the reroute happens at T0+12.
   - **Nobody is free** → released to the Desk as today, with the reason extended: "…; no colleague could take it: <skipped list or 'no agent of the role'>".
4. **When the colleague does not answer in time** (consultation `no_answer`, or the question shift stalls in `escalateStalled` / `blockedQuestionPass`): `escalateEvents` sees `data.adaMissed` and goes **straight to the desk**, not back to Ada. Its note says who was asked and when, for example "Ada could not take it at 10:12; Ivan was asked at 10:12 and did not answer by 10:32".

   The Desk item's text (`routedMessage` / the escalation note) therefore names the colleague and the times, as the owner asked.

Tests (the owner's list): Ada offline and a colleague free → the colleague gets it, no owner item; nobody free → the Desk with the reason; owner-only → the Desk at once, never held; colleague does not answer → the Desk with "who was asked and when", not back to Ada; a design approval kept for Ada → stays.

### 4.11 Files to change

| Area | File | Change |
|---|---|---|
| shared | `src/consultations/routing.ts` (new) | `RoutingReason` schema and codes, `routingText()`, `CONSULT_CHAIN` |
| shared | `src/consultations/group.ts` (new) | pure stance/consensus reducer, `groupTurnCap`, `stepGroupConsultation` |
| shared | `src/consultations/index.ts` | `CONSULT_READ_ONLY_RUNTIMES` moved here; turn kind `agree`; group lines in `renderConsultShift` |
| shared | `src/ceo/owner-only.ts`, `src/questions/index.ts` | `ownerOnlyOfQuestion`; topic `owner` |
| shared | `src/events/consultation.ts`, `src/events/desk.ts` | the events and fields of 4.9; `QuestionEscalated.adaMissed?`, `routeReason?` |
| shared | `src/protocol/runner.ts`, `src/protocol/ipc.ts` | `CONSULT_CHAIN_CAPABILITY`; `ConsultReportSchema` op `agree` and `order`; rpc `consult.reply` |
| shared | `src/ceo/ipc.ts`, `src/prompt/ceo.ts` | CEO actions `consult --group`, `consult-approve`, `consult-refuse`, `consult-close` |
| shared | `src/prompt/commands.ts`, `src/roles/builtin.ts` | the `aom consult ask` routing and order lines (gated by capability) |
| server | `src/consultations/routing.ts` (new) | `routeConsultation`, `subjectCards`, `knowledgeHolders`, `agentSeesProjectSql` |
| server | `src/consultations/agent-open.ts` (new) | `openFromAgent` |
| server | `src/consultations/chain.ts` (new) | `afterConsultationEnded`, `startColleagueStep`, `consultChainPass` |
| server | `src/consultations/group.ts` (new) | approval, fallback, Ada close |
| server | `src/consultations/order.ts` (new) | `applyAgreedOrder` (uses `changeCardOrderIn`) |
| server | `src/commands/consultations.ts` | `openConsultation` new inputs (`kind`, `askerCardId`, `deskItemId`, `routing`, `askerTakesTurns`, `approval`); group step in `recordAnswererReport`; hook call in `endConsultation`; nested budget uses the group turn cap |
| server | `src/projections/consultations.ts` | the new columns and events |
| server | `src/queries/consultations.ts` | `cardConsultations` also by `asker_card_id` |
| server | `src/dispatcher/consultations.ts` | only `active` answerers; skip pending approval |
| server | `src/runner-gateway/consult-rpc.ts`, `handlers.ts` | `consultAskRpc` → `openFromAgent`; `consult.reply`; refuse from `chat`/`ceo` shifts |
| server | `src/runner-gateway/consult-brief.ts` | routing reason, proposal, stances, linked item options |
| server | `src/commands/card-facts.ts` | `overlaps` in facts |
| server | `src/commands/escalation.ts` | `nextRoute` raise step → `routeConsultation`; `Route.reason`; owner-only guard; `answerQuestionEvents` extracted; refuse answering owner-only; `adaMissed` → desk |
| server | `src/commands/questions.ts` | owner-only classification; `startColleagueStep` at `peer`; `routeReason` |
| server | `src/dispatcher/questions.ts` | skip items with an open linked consultation (`questionPass`, `blockedQuestionPass`, `escalateStalled`) |
| server | `src/dispatcher/dispatcher.ts` | call `consultChainPass` after `consultationPass` |
| server | `src/ceo/routing.ts` | do not hold `data.ownerOnly` questions for Ada |
| server | `src/ceo/question-clock.ts`, `src/ceo/held-release.ts` | 4.10: `passOn` routes to a colleague first; `rerouteHeldEvents` |
| server | `src/ceo/actions14.ts`, `src/ceo/wakes.ts` | group open, approve/refuse/close; wake `consult_group_approval` |
| server | `src/governance/audit-export.ts` | `ConsultationEscalated`, `ConsultationOrderApplied` |
| server | `migrations/NNNN_consultation_routing.sql` | 4.9 |
| runner | `src/aom/aom-cli.ts` (+ help) | `consult ask` routing flags, `--with`, `--propose-order`; `consult reply`; `consult agree`; `--order` on answer/decide |
| runner | `src/shifts/supervisor.ts` | import `CONSULT_READ_ONLY_RUNTIMES` from shared; announce `CONSULT_CHAIN_CAPABILITY` |
| docs | `docs/ARCHITECTURE.md` section 15 | the chain with consultations, routing reasons, owner-only, the question clock order |

No web change is needed. GWP-617 shows consultations, including the routing reason.

## 5. Acceptance criteria → design → tests

| Acceptance criterion | Design | Tests |
|---|---|---|
| A builder on card A consults about card B's branch, it goes to B's builder, and the stored reason says why | 4.2 `--about-branch`, 4.3 steps 2–3 | server `consult-routing.test.ts`: branch → card B → `original_builder_agent_id`; `consultation_answerers.routing.code='subject_builder'`, text names the branch and card; the consultation shows on A's brief via `asker_card_id` |
| No known author or reviewer → a senior of the fitting role | 4.3 step 5 | same file: a card without handoffs, topic `design` → a senior architect (`senior_of_role`); no senior → `any_of_role`; holder offline → skipped and listed |
| A colleague's answer never reaches Ada or the owner; an unanswered one goes to Ada, then the owner | 4.4 A and B | `consult-chain.test.ts` (DB): answer → `QuestionAnswered`, no `QuestionEscalated`, no manager item; no_answer → `QuestionEscalated` level `ceo`; Ada escalates → desk; not started in 10 min → Ada; Ada unreachable → desk (card question) or ended (advice); `too_many_open` / no capability / non-read-only runtime → today's question shift; a linked item never gets a question shift |
| Two agents agree on an order, recorded and enforced as a dependency | 4.7 | `consult-order.test.ts` (DB): two cards with overlapping `card_diffs.paths`, overlap in facts, propose + agree → `CardUpdated` dependency then→first via `changeCardOrderIn`, `ConsultationOrderApplied`, zero owner desk items; counter-proposal round; cycle → `applied:false`, Ada question |
| Ada brings three agents into one group, which ends with one outcome within its limits | 4.5 | shared `consult-group.test.ts` (reducer: consensus, no-answer vote, turn cap = rounds × participants, `agree` without proposal refused); server: Ada `--group` of 3 → turns in order → one outcome; limit → no_answer and `consultation_result` wake; an agent group → pending → approved, refused, or fallback after 15 min; without `--group` GWP-614's behaviour is unchanged |
| An owner-only decision always reaches the owner and is never settled by agents | 4.6 | shared `owner-only.test.ts` (`ownerOnlyOfQuestion` per category, topic `owner`, no hit on ordinary code questions); server: owner-only question → desk directly, not held for Ada; `aom answer` on it refused for a peer and for Ada; `consult.ask` owner-only → desk question, no consultation; `decide` refused |
| Every agent-to-agent consultation is stored and audited like child 1 | everything goes through `openConsultation` / `endConsultation` | each new path (agent-opened with routing, question-linked, group, order, held-question reroute) asserts `ConsultationOpened` / `ConsultationEnded` in the audit export and redacted stored turns |
| Owner note (4.10) | 4.10 | `question-clock.test.ts` additions: the five cases listed in 4.10 |

**Regression and the owner-question count:**
- Keep green: `escalation*`, `question*`, `question-flow`, `env-questions`, `stop-loss`, `dispatcher*`, `card-facts`, `card-order*` / dependency tests, `ceo-routing*`, `question-clock*`, the conflict tests, GWP-614's `consultations-core`, `consultations-dispatch`, `consultations-ada`, shared `consultations.test.ts`, `apps/runner/test/aom-cli*` and `consult-shift.test.ts`.
- `nextRoute` keeps its behaviour for every input without a subject. A test that asserted "only a senior of the asker's role", or "held question → owner at T0+12", may change; name every such change in the handoff.
- Seeded scenario (`owner-questions-count.test.ts`): one organization with Ada, two builders, an architect, a reviewer and a tester, and 10 questions (3 about another card's code, 2 design, 2 tests, 1 budget, 1 nobody knows, 1 environment). Only the budget question, the environment question and the one Ada escalates reach the owner (3 of 10). The builder runs the same scenario on the base commit and writes the "before" number in a comment.
- Check every caller of a changed function:
  - `nextRoute`: `raiseQuestion`, `escalateEvents`, `devops-routing.ts`;
  - `architectRoute` / `stopLossRoute` (stop-loss, tester loop): unchanged;
  - `openConsultation`: `consultAskRpc`, `actions14.ts`;
  - `endConsultation`: its five callers in `commands/consultations.ts`;
  - `recordAnswererReport` / `applyConsultReport`;
  - `cardConsultations`;
  - `consultationPass`;
  - `applyQuestionReport`;
  - `questionPass`, `blockedQuestionPass`, `escalateStalled` (also called by the question clock);
  - the routing interceptor;
  - `passOn`;
  - `changeCardOrderIn` (it is only called here, unchanged).

## 6. Risks

- **Size.** About 1,600 changed lines across shared, server and runner. Recorded as risk *large*. If the owner prefers, it splits into (a) routing, `consult ask` routing, the chain, owner-only and 4.10 (4.2–4.4, 4.6, 4.10), then (b) groups and file order (4.5, 4.7). (b) depends on (a).
- **Two carriers for one card question.** The skip is in the same SQL as the dispatch, and the consultation is opened in the same transaction as `QuestionRaised`. A test covers it.
- **The org open limit (default 4).** Question-linked consultations count toward it. When the limit is reached, the question shift fallback applies, so questions are never stuck. An owner can raise `maxOpenPerOrg` (up to 20).
- **Old runners / other runtimes.** Capability and runtime gating keep today's question shift.
- **Keyword classifier.** A miss lets a colleague give advice on an owner-only topic, but never an approval (layer 1). A false hit only sends the question to the owner, as today.
- **Group step inside GWP-614's state machine.** Only `recordAnswererReport` branches on `kind`. Dispatch, misses, deadline and the nested budget stay GWP-614's. Unit tests cover both paths.
- **Order dependency on a card that is building.** Before GWP-611, a plain dependency stops the "then" card's build until the "first" card merges. The thread note says so.
- **Interaction with GWP-616**, which also touches `ceo/routing.ts` and the CEO actions. This card changes only the `ownerOnly` skip, the consult actions and `passOn`.

## 7. Assumptions about GWP-614, checked against the landed code

| # | Assumption | Result | What the design now says |
|---|---|---|---|
| 1 | consultations table + participants with asker, answerers, subject, maxRounds, maxMinutes, status, outcome | **Holds in substance, names differ.** The participant table is `consultation_answerers` (it already has `position`); the asker is `consultations.asker_agent_id`; there is `deadline_at`, not `max_minutes`; the outcome is `no_answer` (underscore); the rows are written only by the projection. | 4.9 adds `routing`, `stance`, `active` to `consultation_answerers` and the new consultation columns through events and the projection. |
| 2 | `openConsultationIn(ctx, tx, input)` and an end function in a transaction with an `afterConsultationEnded` hook | **Partly.** `openConsultation(ctx, tx, input)` and `endConsultation(ctx, tx, …)` exist and run in the caller's transaction; every end path goes through `endConsultation`. There is **no hook**. | This card adds the `afterConsultationEnded` call at the end of `endConsultation` (4.4). Same transaction; no `chain_handled_at` column needed. |
| 3 | read-only consult shifts with reserved capacity, a runner capability, a reply verb `aom consult reply` | **Partly.** Shifts, reserved slots and the read-only allowlist exist. There is **no capability**; only runtimes `claude-code`/`mock` run consult shifts. The answerer's verbs are `aom consult answer\|decide\|no-answer\|clarify`; asking is `aom consult ask --agent`; an agent asker has **no** reply verb. | `CONSULT_CHAIN_CAPABILITY` + the runtime set gate the linked step (3.1). Stances become `agree` and `--order` on the existing report (4.5). `aom consult ask` is extended instead of a new verb; new `aom consult reply` for agent askers (4.2). |
| 4 | maxRounds and maxMinutes per consultation, remaining budget and depth passed to nested ones | **Holds**, but a "round" in GWP-614 is **one answering turn** (`rounds_used` +1 per turn, round-robin over answerers), and the first `answer` ends the consultation. | The group turn cap is `max_rounds × participants`, checked by this card's `stepGroupConsultation`; nested budgets from a group use that cap (4.5). |
| 5 | Ada's `aom ceo consult` with one or more answerers, a limit stop recorded as reported to Ada | **Partly.** The verb is `aom ceo act consult --agent … [--agent …]`: several agents are asked in turn, not as a group. The limit stop reaches Ada (`consultation_result` wake) **only when she is the root asker**. | Groups use `--group` and new approve/refuse/close actions (4.5). For agent-opened consultations the report to Ada is this card's Ada-step question (4.4 B.2); without Ada nothing is raised (4.4 B.3). |
| 6 | audit entries on open and end, turn text redacted, for every consultation through those functions | **Holds.** `ConsultationOpened` / `ConsultationEnded` are audit types; `safeParts` / `redactSecretShapes` run on open, turns and end detail. | Unchanged. This card adds `ConsultationEscalated` and `ConsultationOrderApplied` to the audit types (4.9). |

## 8. For the owner to approve

1. Card-shift questions: the colleague step becomes a consultation (read-only, answers from the code), with today's question shift as the fallback (3.1 B).
2. An advice consultation (`aom consult ask`) that neither a colleague nor Ada can answer ends as "no answer". It reaches the owner only when Ada passes it on. A blocking need still uses `aom question`, which keeps the full chain to the owner (4.4 B).
3. Environment problems and stop-loss arbitration keep their current owner routing (GWP-24 and 22 Oct). Ada picking DevOps for environment work is GWP-616.
4. Agent-opened groups need Ada's approval. Without it within 15 minutes they fall back to a single consultation (4.5).
5. The agreed file order is applied as a dependency by the server, without the owner (4.7).
6. (Owner note of 24 Dec) A blocking question Ada misses goes to the colleague who knows most at T0+12, and to the owner only when nobody can take it or the colleague does not answer in time (4.10).

## 9. Not changed by this card

- GWP-614's single-answerer behaviour, its round-robin for several `--agent`s without `--group`, its limits API and its consult-shift sandbox.
- `aom block` role rules, `changeCardOrderIn`'s checks.
- The web app.

## 10. Revision log

- 24 Dec, after GWP-614 landed:
  - names aligned (section 7);
  - hook added inside `endConsultation`;
  - capability `consult-chain:1` and the runtime set replace the assumed GWP-614 capability;
  - stance on the existing consult report (`agree`, `--order`) instead of `aom consult reply` flags;
  - new `aom consult reply` for agent askers;
  - group turn cap computed on GWP-614's per-turn counter;
  - `askerTakesTurns` for group and order kinds;
  - `asker_card_id` so the asker's card sees the outcome;
  - fallback on the org open limit;
  - Ada report for agent-opened consultations done by the chain;
  - `addDependencyIn` replaced by the landed `changeCardOrderIn`;
  - owner-only reuses the landed `ceo/owner-only.ts` categories;
  - section 4.10 for the owner's question-clock note;
  - `escalateStalled` also skips linked items.
