# GWP-397 Design approval by an architect, not the owner

Design source: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md` (GW2-07), switch 1 "Design approval" and follow-up 2. GW2-07 wins where it and the card differ. Every such difference is listed in section 2.3.

This card builds on GWP-416 (involvement levels, build 1/4). Its design is `docs/investigations/GWP-416-involvement-levels-build-1-4-store-the-level-and-p.md` on that card's branch. **This card depends on GWP-416** (recorded with `aom block --on dependency GWP-416`, see 3.1).

## 1. Question

How does an architect agent, other than the one who wrote the design, approve or send back a card's design at the design gate, so the owner is not asked? After two send-backs Ada decides. The owner sees the design approval only when Ada escalates, and only at check-ins or hands-on. Every decision must be traceable, and today's gate switches and high-risk detection must stay as they are.

## 2. Findings

### 2.1 What the code has today (checked 2026-12-20, base `177f59670`)

- **The gate.** `design_gate` is a `human` approval stage (`packages/shared/src/workflows/builtin/code-v7.ts`, approver `project_owner`), guarded by `when designGate`. Code v8 (`code-v8.ts`) is the newest `code` version. New cards take the newest built-in version; cards in flight stay pinned (`resolveWorkflow`, `catalogue/loader.ts`).
- **The decision at hand-off.** `applyShiftReport` in `apps/server/src/commands/shifts.ts` (around line 885) calls `decideDesignGate` (`commands/design-gate.ts`: high-risk paths, then the card switch, then the project switch). It resolves the outcome with `{ ...workflowCard, designGate }`, checks Build's required fields when the card goes to the gate, and appends `DesignGateDecided` (projection `projections/design-gate.ts`: `cards.design_gate_required/_reason/_paths`).
- **The approval step.** `enterHumanStep` (`commands/approval.ts`) raises a `QuestionRaised` Desk item (subkind `approval_step`, `routedTo: 'manager'`, `data.design`) plus `ApprovalRequested`. `decide()` appends `ApprovalDecided` and `StageCompleted`, with `rework` on a send-back. `sendBackStep` refuses an empty comment. `cards.approval` (jsonb) holds the approver, the state, `sentBackCount` and `lastSendBack`. `approvalActivity` writes `card_activity` rows (kind `approval`), which are the card history.
- **Send-back reasons in the next brief.** `personSendBack` (`runner-gateway/brief.ts:180`) reads `card.approval.lastSendBack` and `card.qa.lastSendBack`. `reviewCommentsOf` puts the newest one into `brief.reviewComments`. The prompt shows these under "Review comments to address" when `reworkRound > 0` (`packages/shared/src/prompt/shift-prompt.ts:639`). The reviewer's name is looked up in `users`, so an agent's send-back needs its own lookup.
- **Never reviewing your own work.** The dispatcher's `reviewGuard` clause (`dispatcher/candidates.ts:111`) keeps every agent in `cards.excluded_agent_ids` away from a non-builder stage. The same `eligibility()` clauses drive the board's "could anyone ever take this card" check (`queries/workability.ts`). `ReviewRequested` fills the list; a plain `StageCompleted` into an agent stage clears it.
- **Roles.** The architect role (`packages/shared/src/roles/builtin.ts`, version 7) is claimed by `st.claim_role`. `claimableStages` is informational only. Prompt outcome commands come from `commandForOutcome` (`packages/shared/src/prompt/commands.ts`), which switches on the outcome id. `approve` is already the code review's command, so a design review must branch on the outcome's `data` kind first.
- **Outcome data.** `outcomeDataSchema(kind)` (`packages/shared/src/protocol/ipc.ts:160`) validates outcome data. The runner CLI verbs are in `apps/runner/src/aom/aom-cli.ts` (for example `design`, `investigate`, `review`).
- **Shift kinds.** `ShiftKind` has no review kind for designs. A design review that reads the card branch is a normal `card` shift at an agent stage, with `worktree: 'reuse'`. Question shifts have no worktree, so they cannot read the design report on the card branch.
- **The name `design_review` is taken.** `cards.design_review` is the assumption review of a design made before its dependencies landed (`shifts.ts:731`, `candidates.ts:258/277`). The new state therefore gets another name: `design_approval`.

### 2.2 What GWP-416 (card A) adds, which this card uses

From the GWP-416 design (in build now):
- `apps/server/src/ceo/involvement.ts`: `involvementSwitch(db, orgId, kind): Promise<'ada' | 'owner'>` and `involvementLevelOf(db, orgId)`. Both return the owner side ("owner", hands_on) unless the CEO is active. A policy without an `involvement` block reads as **hands_on** (GW2-07 7.3). New organizations get **check_ins**.
- The routing interceptor (`ceo/routing.ts`) holds an `approval_step` item at `design_gate` for Ada when `design_approval` is `ada` (`involvementRoute`). The hold has a deadline (`INVOLVEMENT_HOLD_MINUTES` = 120) and the column `desk_items.held_for`.
- The new CEO action `approve-step` (class `card.approve_step`) with params `{ card, decision: 'approve' | 'send_back', note }`. It runs the shared core `applyApprovalDecision(...)`, split out of `decide()`. `ApprovalDecided` gains `byAgentId` and `involvement`.
- The event `InvolvementDecisionTaken` (for "Decided for you", GWP-419). It has `change.kind: 'design_report'`.
- Its follow-up list says: "An architect reviews designs before Ada approves (GW2-07 follow-up 2)". That is this card.

### 2.3 Where GW2-07 and the card differ (GW2-07 wins)

1. **When the architect review runs.** GW2-07 row 1: at **check-ins** and **hands-on** design approval is "Ask me": the owner approves, as today. Only "Ada decides" (the hands-off preset, or the switch set by hand at any level) has "an architect checks the design first". The card text reads as if the architect reviews at every level. **Design:** the architect review runs only when `involvementSwitch(org, 'design_approval') === 'ada'`. With "Ask me" the gate is exactly today's owner approval. This also keeps GW2-07's promise that hands-on is today's behaviour.
   This still meets AC7 ("on hands-on and check-ins an Ada escalation puts the design approval on the owner's Desk"). Ada escalation happens only when the switch is "Ada decides". At check-ins or hands-on that means the owner set the switch by hand, and then Ada may escalate to the owner. At hands-off she may not.
2. **The default level.** The card says to treat a missing level as check-ins. GW2-07 7.3 and GWP-416 read a missing block as hands_on. For this card the result is the same: switch 1 is "Ask me" at both levels, and an Ada escalation reaches the owner at both. We use GWP-416's accessors unchanged and add no second accessor.
3. **"Ada confirms or escalates"** (GW2-07 follow-up 2) vs the card's "an architect approval moves the card on" (AC8). **Design:** the architect's approval passes the gate at once. "Ada confirms" is met by the record: the approval is written as an `InvolvementDecisionTaken` (matter `design_approval`, change = the design report), so it shows in Ada's "Decided for you" report. The owner can correct it there (GWP-419).
4. **Ada unavailable at hands-off.** GW2-07 section 2: "If Ada is paused or cannot run, every item waits on the owner's Desk". GWP-416 builds that rule (`involvementSwitch` returns `owner` when the CEO is not active, and holds are released when the CEO is paused or unreachable). The card says no path may ever reach the owner at hands-off. **Design:** we keep GW2-07's rule for an unavailable Ada, and close every other path (5.6). The hands-off acceptance test runs with an active, reachable CEO.

## 3. Options compared

### 3.1 Order with GWP-416

- (a) Build alone, with a local accessor that returns check-ins, and our own way for Ada to approve. This duplicates GWP-416's `approve-step`, interceptor hold and `applyApprovalDecision`, in the same files (`approval.ts`, `ceo/routing.ts`, `ceo/actions*.ts`). The two cards would conflict when they merge, and the logic would drift.
- (b) Depend on GWP-416, and use its `involvementSwitch`, `involvementLevelOf`, hold and `approve-step`.

**Chosen: (b).** GWP-416 is already in Build. Until it merges, only this design runs. The "one accessor" rule (requirement 5) is then met by GWP-416's own helpers, with no second accessor to agree on.

### 3.2 How the architect review runs

- (a) **A question shift** on the gate's Desk item, routed to the second architect. This has no worktree, so the reviewer cannot read the design report on the card branch or the code next to it, and the chain's escalation rules would need many exceptions.
- (b) **A new shift kind and dispatcher pass** for reviews inside the human stage. This means a new dispatch path, new claim and lease handling, a new brief, and the workability check does not cover it.
- (c) **A new agent stage `design_review`** (claim role architect, `worktree: 'reuse'`) in a new built-in version, **code v9**. It is dispatched like any card stage. The existing `reviewGuard` with `excluded_agent_ids` keeps the designer away, and the workability check already says when nobody can take it.

**Chosen: (c).** It reuses the dispatcher, the claim, the worktree, the brief, the board and the self-review guard. It costs a new workflow version, which is how every earlier change to the flow shipped (v3 to v8). Cards on v8 and earlier keep today's gate (with GWP-416's Ada hold when the switch is "Ada decides").

### 3.3 Where the send-back count lives

- (a) Count `ApprovalDecided` or `StageCompleted` events at read time. This is fragile, because the gate episode boundaries are implicit.
- (b) A projected jsonb `cards.design_approval` written by new events. It holds the count, the designers, the route and the last send-back, and resets when a new design episode starts.

**Chosen: (b).**

## 4. Design

### 4.1 Workflow: `code` v9 (`packages/shared/src/workflows/builtin/code-v9.ts`, new)

v8 plus one agent stage between `investigate` and `design_gate`. Register it in `builtin/index.ts` (`BUILTIN_WORKFLOWS`, exports) and export `DESIGN_REVIEW_STAGE = 'design_review'`.

```ts
export const DESIGN_REVIEW_STAGE = 'design_review';
// investigate.handoff: to DESIGN_REVIEW_STAGE (was design_gate)
const review = {
  id: DESIGN_REVIEW_STAGE,
  label: 'Design review',
  column: 'Design',
  kind: 'agent',
  claimRole: 'architect',
  seniorOnly: true,
  doneCriteria: 'Another architect read the design report against the card (requirements, acceptance criteria, constraints), the code and earlier decisions, and approved it (on to Build) or sent it back with reasons.',
  // Only when the server routes the design to an architect (switch 1 at "Ada decides" and a second architect can take it).
  when: { field: 'designReview', equals: true },
  outcomes: [
    // Skip path: when the stage is inactive, skipInactive follows the first applicable success outcome, so the card
    // reaches design_gate (itself skipped when designGate is false) exactly as on v8.
    { id: 'skip', label: 'No design review', kind: 'success', to: DESIGN_GATE_STAGE, event: 'StageCompleted',
      when: { field: 'designReview', equals: false } },
    { id: 'approve', label: 'Approve the design', kind: 'success', to: 'build', event: 'StageCompleted',
      data: 'designReview', when: { field: 'designReview', equals: true } },
    { id: 'send_back', label: 'Send the design back', kind: 'failure', to: 'investigate', event: 'StageCompleted',
      data: 'designReview', rework: true },
    // Server-only (never offered to the agent: filter it out of brief.shift.outcomes): the second send-back goes to Ada.
    { id: 'to_ada', label: 'Ada decides the design', kind: 'failure', to: DESIGN_GATE_STAGE, event: 'StageCompleted' },
  ],
  worktree: 'reuse',
  maxShiftMinutes: 45,
  requiredCapabilities: [DESIGN_REVIEW_CAPABILITY],   // 'design-review:1', see 4.6
};
```

- `workflowView` (`commands/cards.ts:88`) adds `designReview: c.design_approval?.route === 'architect' && c.design_approval?.state === 'reviewing'`.
- The builder checks that `explain.ts`, the workflow lint and the board column code accept an outcome whose guard is false in normal use (`skip`). If the lint warns, add `skip` to its list of known guard patterns. Do not change the guard semantics.
- Keep `design_review` out of `REVIEW_ROUND_STAGES` (`commands/stop-loss.ts`). A design review is not a code review round, but its shifts count in the card's `shifts` budget like any shift.
- `brief.shift.outcomes` for the stage lists only `approve` and `send_back` (filter `to_ada`, which only the server appends, and `skip`).

### 4.2 Data model

**Migration** `apps/server/migrations/<next free>_design_approval.sql`. GWP-416 takes 3057, so check the next free number at build time:

```sql
ALTER TABLE cards ADD COLUMN design_approval jsonb NULL;
```

**`cards.design_approval`** (projected only; shape in `packages/shared/src/cards/design-approval.ts`, new):

```ts
export const DESIGN_SEND_BACK_LIMIT = 2;           // fixed (GW2-07 does not make it configurable)
export const DesignDeciderRole = z.enum(['architect', 'ada', 'owner']);
export interface DesignApprovalDoc {
  route: 'architect' | 'ada' | 'owner';            // who has the design now
  state: 'reviewing' | 'sent_back' | 'with_ada' | 'with_owner' | 'approved';
  designerAgentIds: string[];                      // every architect who handed off a design in this episode
  reviewerAgentIds: string[];                      // architects who reviewed in this episode
  sendBacks: number;                               // architect + Ada send-backs in this episode
  lastSendBack?: { role: 'architect' | 'ada'; agentId: string; name: string; reasons: string[]; note?: string; at: string };
  decidedBy?: { role: DesignDeciderRole; agentId?: string; userId?: string; name: string; at: string; note?: string };
  episodeStartedAt: string;
}
```

**Episode rule (the count is per design per card).** An episode starts at a design hand-off when `design_approval` is null or its state is `approved`. That covers the first design, a card sent back to design from a later stage, and a manager move after approval. Inside an episode the count runs until the gate is passed. A new hand-off after a send-back continues the same episode.

**New events** (`packages/shared/src/events/design-approval.ts`, new; register them with the card events). Each one is projected into `cards.design_approval` and into a `card_activity` row (kind `approval`), with `agent_id` or `user_id` set, the role in the summary and the reasons in `reason`:

| Event | Payload | History row (`card_activity.summary` / `reason`) |
| --- | --- | --- |
| `DesignReviewRequested` | `cardId, designerAgentIds[], round, toStage: 'design_review'` | "Design review requested (round n)" |
| `DesignApprovalDecided` | `cardId, decision: 'approved' \| 'sent_back', by: { role, agentId?, userId? }, reasons: string[] (min 1 when sent_back), note?, round, criteria?[]` | "Design approved by architect <name>" / "Design sent back by architect <name>"; reasons joined |
| `DesignApprovalEscalated` | `cardId, from: 'architect' \| 'ada', to: 'ada' \| 'owner', reason: 'second_send_back' \| 'no_second_architect' \| 'reviewer_gone' \| 'ada_escalated', by?: { agentId }, note?, reasons?: string[]` | "Design approval escalated to Ada: second send-back" and so on |

Projection of `DesignReviewRequested`: move the card to `design_review` (`moveTo`, status queued) with `excluded_agent_ids = designerAgentIds` (like `ReviewRequested`, never `'{}'`), and set `route='architect', state='reviewing'`.

Ada's and the owner's decisions at `design_gate` keep using `ApprovalDecided` (GWP-416 core). The card projector for `ApprovalDecided` additionally updates `design_approval.decidedBy` (role `ada` when `byAgentId` is the CEO agent, else `owner`) and, on a send-back, `design_approval.lastSendBack` and `sendBacks`. `approvalActivity` writes `agent_id` instead of `user_id` when `byAgentId` is set, with the summary "Ada approved the design" or "Ada sent the design back".

### 4.3 Routing at the design hand-off (`commands/shifts.ts`, investigate branch around line 885)

After `decideDesignGate`, when `gate.required`, the workflow has `DESIGN_REVIEW_STAGE` and the design is not stopped for a split:

```ts
const route = await designApprovalRoute(tx, card, agent.id);   // new, apps/server/src/commands/design-approval.ts
// 'owner' : involvementSwitch(tx, org, 'design_approval') === 'owner'  -> today's gate (designReview=false)
// 'ada'   : switch 'ada' and (episode.sendBacks >= DESIGN_SEND_BACK_LIMIT or no second architect can take it)
// 'architect' : switch 'ada' and a second architect can take design_review
resolved = resolveOutcome(wf.definition, { ...workflowCard, designGate: true, designReview: route === 'architect' }, card.stage, 'handoff');
```

- **`architect`:** check Build's required fields (as for the gate today), then append `DesignReviewRequested` (it replaces the plain `StageCompleted` as the moving event; the builder follows how `ReviewRequested` replaces it for the code review). The designer ids are the episode's `designerAgentIds` plus this agent. Thread message: "<REF> goes to design review by another architect (the design approval is Ada's at your involvement level)." The accept message tells the designer an architect reviews it next.
- **`ada`:** the card goes to `design_gate` as today, where GWP-416's interceptor holds the item for Ada. Also append `DesignApprovalEscalated { from: 'architect', to: 'ada', reason }`, with reason `no_second_architect`, or `second_send_back` when the episode already reached the limit (so a design Ada sent back comes back to Ada, not to a reviewer).
- **`owner`:** unchanged (no new event). The gate is today's owner approval.

**"Can a second architect take it"** (`secondArchitectFor(tx, card, designerIds)`): evaluate the dispatcher's own `eligibility()` clauses over hired agents, the way `queries/workability.ts` does: `scope, role, senior, reviewGuard, tier, caps, home, repo, env, office, vault, worktree`, for the stage `design_review` and an `excluded_agent_ids` of `designerIds`. Require `status='active'` and not paused. Do not require online: an offline architect gets the card when it comes back, as reviewers do today. Put the SQL next to `cardWorkability` and reuse `AGENT_REFS`, so "nobody can review" can never drift from the dispatcher.

**Reviewer gone later (sweep).** In the workflow reactor's periodic pass, a card queued at `design_review` that `secondArchitectFor` now says nobody can take (the other architect was retired, paused or moved) is routed to Ada: `DesignApprovalEscalated { reason: 'reviewer_gone' }` plus `StageCompleted` via the `to_ada` outcome. Without this the card would wait forever.

### 4.4 The review shift

**Brief.** It is a normal card brief (`buildBrief`) for the stage: the card's spec fields, the Investigation section (report path, summary, `investigation.text` when the report is in the vault or carried), handoffs, thread, ledger entries, standing orders, the project vault (read-only) and the worktree on the card branch. Add a `designReview` block to `ShiftBrief` (`packages/shared/src/protocol/runner.ts`) with:
- `round`;
- `designerNames`;
- `previousSendBacks`: the reasons given earlier in this episode;
- `acceptanceCriteria`: the card's acceptance criteria split into lines, so the checklist can name each one.

**Role text.** The architect role becomes version 8. Add one paragraph to `ARCHITECT_INSTRUCTIONS` and add `{ workflowKey: 'code', stageId: 'design_review' }` to `claimableStages`:

> Design review. When your shift is the Design review stage, you review another architect's design; you change nothing (no edits, no commits). Check it against (a) the card: every requirement and acceptance criterion is addressed and no constraint is broken; (b) the code: the files, modules and APIs it names exist and the approach fits them; (c) earlier decisions: `aom ledger search` and the project's decision notes in the vault, none contradicted. Then approve (`aom design-review approve`) or send it back with at least one concrete reason per gap (`aom design-review send-back --reason "<what is missing or wrong>"`). Do not ask the owner to approve a design; the server routes it.

**Prompt command** (`commandForOutcome`): check `outcome.data === 'designReview'` **before** the `approve` case:
- `approve`: `aom design-review approve --note "<why it meets the card>" --checklist-file <criteria.json>`
- `send_back`: `aom design-review send-back --reason "<gap>" [--reason "<gap>"]... [--checklist-file <criteria.json>] [--note "<more>"]`

**Outcome data** (`outcomeDataSchema('designReview')`, schema `DesignReviewDataSchema` in `packages/shared/src/cards/design-approval.ts`):

```ts
export const DesignReviewDataSchema = z.object({
  reasons: z.array(z.string().trim().max(2000)).max(20).default([]),
  criteria: z.array(z.object({
    criterion: z.string().trim().min(1).max(500),
    verdict: z.enum(['addressed', 'missing', 'unclear']),
    note: z.string().max(1000).optional(),
  })).max(60).default([]),
});
```

**Runner** (`apps/runner/src/aom/aom-cli.ts`): add the verb `design-review` with the subcommands `approve` and `send-back`. `--reason` can be repeated. The CLI refuses `send-back` without a non-empty `--reason` (the server refuses too). The checklist file has the same shape as `criteria`. The runner advertises `DESIGN_REVIEW_CAPABILITY` ('design-review:1', in shared next to `READONLY_DESIGN_CAPABILITY`), so an older runner never gets a stage its CLI cannot report. Add a deterministic branch to `apps/runner/src/adapters/mock-agent.ts` for `design_review`: it sends back, with the reason "Acceptance criterion not addressed: <line>", when an acceptance-criterion line has no key word in the design report text, and approves otherwise. Mock and E2E runs then cover both paths.

**Applying the report** (`applyShiftReport`, a new branch for `card.stage === DESIGN_REVIEW_STAGE`, in a helper `applyDesignReview` in `commands/design-approval.ts`). The checks come first, in this order:
1. **Self-approval refused** (AC4): `agent.id ∈ design_approval.designerAgentIds` gives "you wrote this design: another architect reviews it". The dispatcher already keeps the designer away; this check is defence in depth.
2. **Reason required** (AC3): for `send_back`, `reasons.map(trim).filter(Boolean)` must have at least one entry, else "a send-back needs at least one reason (`--reason "<what is missing>"`)". Empty strings are dropped before storing.
3. **Approve must be consistent:** an `approve` with any criterion marked `missing` is refused ("you marked <criterion> missing: send the design back").
4. **The reviewer changed nothing:** the report's head must equal the head at shift start (`ShiftStarted.worktree.headSha`; use the same comparison the code review uses for its verdict head). Otherwise "a design review changes nothing: the design is the designer's".

Then:
- **approve:** `StageCompleted(design_review → build)` (outcome `approve`) and `DesignApprovalDecided { decision: 'approved', by: { role: 'architect', agentId } }`. Thread: "<name> (architect) approved the design of <REF>: <note>". Also emit GWP-416's `InvolvementDecisionTaken`: `section: 'decided'`, `matter: 'design_approval'`, `basis: switchBasis(policy, 'design_approval')`, `level`, `what: "Architect <name> approved the design of <REF>"`, `why: note`, `change: { kind: 'design_report', cardId, sha: investigation.commit }`, `reversible: false`. The card then moves on exactly as after an owner approval (AC8): Build gets the same `toStage` and the same required-field check, made at hand-off.
- **send_back** with `sendBacks + 1 < DESIGN_SEND_BACK_LIMIT`: `StageCompleted(design_review → investigate, rework)`, `DesignApprovalDecided { decision: 'sent_back', reasons, by: architect }`, a thread comment by the reviewer ("Design sent back:" plus one bullet per reason), and card affinity for the designer (the latest designer, as review findings go back to their builder) so the designing architect revises it.
- **send_back** that reaches the limit (the second one): `DesignApprovalDecided { sent_back, reasons }`, then `DesignApprovalEscalated { from: 'architect', to: 'ada', reason: 'second_send_back', reasons }`, then `StageCompleted` via `to_ada` (→ `design_gate`). The card does not go back to the designer or the reviewer (AC6). The reasons are on the thread, and the gate's Desk item (held for Ada) carries them in `data.designReview = { sendBacks, lastReasons, reviewerName, round }`. `deskQuestion` reads `card.design_approval` for this.

**The designer's next brief** (AC2): extend `personSendBack` (`brief.ts:180`) with a third source, `card.design_approval.lastSendBack`. Its name is `${name} (design review)` for an architect and `Ada (design approval)` for Ada. The agent name comes from `agents`, not `users`. `criteriaMissed` holds the criteria marked `missing`, and `comments` is the reasons as bullets plus the note. The newest of the three sources wins, as today. The rework flag on the `StageCompleted` raises `rework_round`, so "Review comments to address" is rendered. Keep `personGrantSinceLastBuild` (`stop-loss.ts`) in step, as the existing comment there asks: an agent's design send-back is **not** a person's grant.

### 4.5 Ada at the gate (on top of GWP-416)

At `design_gate`, with switch 1 at "Ada decides", GWP-416 holds the item for Ada and gives her `approve-step` (approve or send back). This card adds:
- **`decision: 'escalate'`** in `approve-step` params. A note is required ("why you want the owner to decide"). At **check_ins or hands_on** (`involvementLevelOf`), it releases the hold: the same Desk item becomes visible on the owner's Desk, and its `doing` gets "Ada asks you to decide: <note>". It also appends `DesignApprovalEscalated { from: 'ada', to: 'owner', reason: 'ada_escalated', note }`. At **hands_off** it is refused: "At hands-off you decide designs: approve or send back".
- **Ada's send-back** (`send_back`) needs a note (GWP-416 already requires one). It counts in `sendBacks` and sets `lastSendBack` (role `ada`). The next hand-off of this episode goes straight back to Ada (4.3), with the reasons in the designer's brief.
- **The owner's decision** after an escalation is today's `approveStep` / `sendBackStep`: the owner's approval stays the final step (constraint).

### 4.6 Hands-off: no path to the owner's Desk (AC1, AC7)

Each path that can put a design approval in front of the owner, and how this card closes it when the matter is the design gate and `involvementLevelOf === 'hands_off'`:

| Path | Rule |
| --- | --- |
| The gate item is created (`enterHumanStep` → `QuestionRaised`) | GWP-416's interceptor holds it for Ada (`involvementRoute` → `'ada'`). Assert it in the test |
| The hold deadline passes (`releaseExpired`) | For a held `approval_step` at `design_gate` at hands_off: **renew** the hold (new deadline, wake Ada again) instead of releasing it. Put this in one predicate, `designGateMustStayWithAda(db, item)`, used by every release path |
| Ada's triage `pass` / `dismiss` of the held item | Refused by the same predicate, with the same message as `escalate` |
| Ada's `approve-step` would become a recommendation (low confidence, policy `recommend`) | Before the engine creates a `ceo_recommendation` Desk item for `card.approve_step` on a design gate at hands_off, refuse the action ("decide: approve or send back"), so Ada runs it again as a decision. The builder finds the place in `ceo/engine.ts` where a prepared action turns into a recommendation |
| Ada's informational "CEO decided" Desk item (`ceoDecisionItemEvents`) | Not created for `approve-step` on a design gate. Her decisions go to "Decided for you" (`InvolvementDecisionTaken`) only |
| `escalate` (4.5) | Refused at hands_off |
| The CEO is paused, disabled or unreachable | GW2-07 section 2 rule, built by GWP-416: the owner decides. A documented deviation from the card (2.3 point 4) |

### 4.7 API and web

- `CardApprovalSchema` (`packages/shared/src/api/approval.ts`): `design` gains `history` and `decidedBy`.
- The card detail (`CardDto` / `getCardDetail` in `queries/cards.ts`) gains `designApproval: DesignApprovalDto | null`, so it shows even when the card never stopped at `design_gate` (architect approval). It is built from `cards.design_approval` plus the `card_activity` rows of kind `approval`:

```ts
DesignApprovalDto = {
  route, state, sendBacks, limit: 2,
  decidedBy: { role: 'architect' | 'ada' | 'owner', name, at, note } | null,
  history: Array<{ at, role, name, outcome: 'approved' | 'sent_back' | 'escalated' | 'requested', reasons: string[], note: string | null }>,
}
```

- **Web:** a new `DesignApprovalHistory` component (in `DesignGatePanel.tsx` next to `ApprovalDesign`) on `CardDetail.tsx`. It has a line "Design approved by <name> (architect | Ada | owner)" (`data-testid="design-approved-by"`) and the history list, with the reasons of each send-back (`design-sendback-reasons`). `ApprovalDesign` (the approval panel at the gate) shows the same history above the report, so Ada's or the owner's view shows the architect's reasons. The copy uses role words only: "architect", "Ada", "you".
- `GET` responses are additive. Old clients ignore the new fields.

### 4.8 Files to change

| Area | Files |
| --- | --- |
| Shared | `workflows/builtin/code-v9.ts` (new), `workflows/builtin/index.ts`; `cards/design-approval.ts` (new: doc type, limit, `DesignReviewDataSchema`, capability const); `events/design-approval.ts` (new) and the event registry; `protocol/ipc.ts` (`outcomeDataSchema('designReview')`); `protocol/runner.ts` (`ShiftBrief.designReview`); `prompt/commands.ts`; `roles/builtin.ts` (architect v8); `api/approval.ts`, `api/cards.ts` (DTOs) |
| Server | `commands/design-approval.ts` (new: `designApprovalRoute`, `secondArchitectFor` (or in `queries/workability.ts`), `applyDesignReview`, `designGateMustStayWithAda`); `commands/shifts.ts` (hand-off routing and the stage branch); `commands/approval.ts` (`deskQuestion` data, the `ApprovalDecided` extras); `commands/cards.ts` (`workflowView.designReview`); `projections/cards.ts` (new events, `ApprovalDecided` → `design_approval`, the activity agent id); `runner-gateway/brief.ts` (`personSendBack`, the `designReview` block, outcome filter); `ceo/*` (GWP-416's `approve-step` gains `escalate`, plus the release, triage and recommendation guards); the workflow reactor sweep (`reviewer_gone`); `queries/cards.ts` (DTO); migration |
| Runner | `aom/aom-cli.ts` (`design-review` verb), capability advertisement, `adapters/mock-agent.ts` |
| Web | `components/DesignGatePanel.tsx` (`DesignApprovalHistory`, `ApprovalDesign`), `pages/CardDetail.tsx` |
| No change | `packages/shared/src/workflows/design-gate.ts`, `decideDesignGate`, `setCardDesignGate`, `setProjectDesignGate`, `cardDesignGateRefusal` (requirement 7), code v7 and v8 |

## 5. Acceptance criteria → design → tests

| AC | Design | Test (where) |
| --- | --- | --- |
| 1 Hands-off: never a design approval on the owner's Desk, even after two send-backs | 4.3, 4.4, 4.6 | **Integration** `apps/server/test/design-approval-hands-off.test.ts` (helpers `pipeline.ts`, `ceo.ts`, `act`): org at hands_off, active CEO, two architects. Design → review → send back (reason) → revise → review → send back → held for Ada → Ada `approve-step approve` → Build. After every step, assert the owner's Desk list (`queries/desk.ts`) has no item for the card, and no `QuestionRaised`/`DeskItemCreated` for the card without an involvement hold. Advance the clock past the hold deadline and assert it is renewed, not released. Assert Ada's `escalate` and triage `pass` are refused |
| 2 A weak design is sent back with a reason on the thread and in the next brief | 4.4 | **Integration** `design-approval-review.test.ts`: report `send_back` with reason "Acceptance criterion 'X' is not addressed" → the thread has the comment, `card_activity` has the row, and `buildBrief` for the designer's next shift has `reviewComments[0].comments` containing the reason and `reworkRound > 0`. **Runner unit:** the mock agent sends back a report missing a criterion |
| 3 A send-back with no reason is refused | 4.4 check 2, CLI | Server unit: `send_back` with `reasons: []` and with `['  ']` is refused, and the card stays at `design_review`. Runner CLI unit: `send-back` without `--reason` gives a usage error |
| 4 The designer cannot approve; the review is never given to the designer | `excluded_agent_ids`, 4.4 check 1 | Dispatcher unit: `candidateCards` for the designer at `design_review` is empty, and for the other architect it has the card. Server: the designer's `approve` report is refused |
| 5 No second architect → Ada | `secondArchitectFor`, 4.3 | Unit: one architect only → `DesignApprovalEscalated(no_second_architect)`, the card is at `design_gate` held for Ada. Also an architect on another workstation (home clause) → Ada. Sweep: the second architect retired while queued → `reviewer_gone` → Ada |
| 6 After the second send-back → Ada, not the reviewer | 4.4 | Unit: the 1st send-back → `investigate` (designer affinity); the 2nd → `design_gate` with `to_ada`. The count is per episode: after an approval and a later return to design, the count starts at 0. A design Ada sent back comes back to Ada on the next hand-off |
| 7 Hands-on / check-ins: an Ada escalation reaches the owner; hands-off: not | 4.5 | Unit: switch 1 hand-set to `ada` at check_ins and hands_on → `escalate` releases the item to the owner's Desk with Ada's note. hands_off → refused. Default (no involvement block): switch `owner` → today's gate, no review (regression) |
| 8 An architect approval moves the card on like an owner approval | 4.4 approve | Integration: after `approve` the card is at `build`, queued, with the same fields and events as after `approveStep` (compare `stage`, `status`, `excluded_agent_ids`, Build's required fields checked) |
| 9 History and the card detail show every decision and who approved | 4.2 events, 4.7 | Server: `card_activity` rows for requested, sent back ×2, escalated and approved, with agent ids and reasons. `getCardDetail().designApproval.decidedBy.role` is `architect`, then `ada` in the Ada flow. **Web** (vitest + testing-library) `design-approval-history.test.tsx`: shows "approved by … (architect)", Ada and owner variants, and the send-back reasons |
| 10 Existing gate behaviour and tests unchanged | v7/v8 untouched; switch `owner` = today | The existing `design-gate*`, `approval-step*`, `owner-approval*`, Desk-level and web `design-gate-panel` / `approval-step` suites pass unchanged. Add one v9 test: with the switch at `owner`, v9 behaves exactly like v8 (the `skip` outcome → `design_gate` → owner Desk item) |

Shared unit tests: the v9 definition parses; `resolveOutcome` from `investigate.handoff` gives `design_review` / `design_gate` / `build` for (`designReview`, `designGate`) = (true,true) / (false,true) / (false,false); `DesignReviewDataSchema`; `commandForOutcome` gives `aom design-review ...` for `data === 'designReview'` and still `aom review approve ...` for the code review.

Server tests that need Postgres run with the per-run database (`AOM_TEST_RUN_ID`), as in GWP-318. Hand the integration files to the tester if they cannot run in the build sandbox. No existing E2E spec covers the design gate, so no `aom e2e-change` is needed. A new E2E spec, if wanted, is the tester's normal work.

## 6. Risks

1. **Dependency on GWP-416.** The names (`involvementSwitch`, `involvementLevelOf`, `approve-step`, `applyApprovalDecision`, `InvolvementDecisionTaken`, `held_for`, `INVOLVEMENT_HOLD_MINUTES`) are from its design. Read the merged code first and adapt to the names it actually has. Run `aom git merge-main` before building.
2. **A new workflow version.** Tests that compare the newest `code` definition with v8 (search for `codeWorkflowV8` and `getBuiltinWorkflow('code')` in the tests) may need the new version. Those tests are about the version, not about gate behaviour, so updating them does not break AC10. Name each one in the handoff.
3. **`skip` outcome trick.** If `skipInactive` or the lint treats guarded success outcomes differently than read here (`workflows/resolve.ts`), the alternative is to route the hand-off to `design_review` explicitly from the server. Test the three resolve cases first.
4. **Workstation affinity.** `worktree: 'reuse'` ties the review to the card's home workstation. A second architect elsewhere cannot review, and the design goes to Ada. This is correct (the same rule as code reviewers), and the card thread says why.
5. **Ada unavailable at hands-off** reaches the owner (GW2-07 section 2). This is a deliberate deviation from the card's wording; see 2.3 point 4.
6. **Cost.** One more Opus architect shift per gated design. It runs only when switch 1 is "Ada decides" and the design gate stops the card (large or high-risk designs, or the gate switched on).
7. **Rework counters.** A design send-back raises `rework_round` (needed for the brief). The CEO's "more than 4 rework rounds" standing order then counts design rounds too. This is acceptable, because the limit of 2 caps them.

## 7. Follow-ups (not in this card)

- Ada as approver of `approval_step` / `owner_approval` for section 3 merges and the sensitive-code switch is GWP-416's.
- "Decided for you" rendering of the architect's approval is GWP-419 (this card only writes the event).
