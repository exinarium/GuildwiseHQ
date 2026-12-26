# GWP-416 Involvement levels, build 1/4: store the level and switches, and apply them

Design source: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md` (GW2-07). Where this report and GW2-07 differ, GW2-07 wins, except for the conflicts settled in section 2, where GW2-07 contradicts itself and the stricter rule is used.

## 1. Question

How do we store the involvement level, the per-kind switches and "go with your recommendations" with the CEO policy, and apply them to the CEO policy, the owner-reserved delegations, the stop-loss caps, the workflow approval steps (merge gate included), the DevOps approvals and the section 3 prompts (CI, tests, pins, rebases, merges)? Hands-on must keep today's behaviour exactly. The always-yours list must stay the owner's.

## 2. Findings

### 2.1 What the code has today (checked 2026-12-20)

- **Policy.** `packages/shared/src/ceo/policy.ts` has `CeoPolicySchema` (`classes`, `desk`, `delegated`, `minConfidence`, `limits`), `DEFAULT_CEO_POLICY`, `HARD_NEVER`, `OWNER_RESERVED_KEYS`, `deskMode`, `reservedKeyOfDesk` and the pure `evaluatePolicy`.
- **Storage.** The policy is a JSON column `ceo_settings.policy`, written only by the events `CeoEnabled` (provisioning) and `CeoPolicyChanged` (projection `apps/server/src/projections/ceo.ts`). `loadCeo` (`apps/server/src/ceo/state.ts`) parses it with `CeoPolicySchema` and `withNewClasses`. An optional block added to the schema needs no SQL migration.
- **Write path.** `updateCeoPolicy` and `resetCeoPolicy` (`apps/server/src/ceo/commands.ts`): owner only (`requireOwner`), version bump, a `delegation_unconfirmed` 409 for new delegations, and a `CeoPolicyChanged` audit event. Routes: `GET/PUT /api/ceo/policy` and `POST /api/ceo/policy/reset` (`apps/server/src/routes/ceo.ts`). Admins can read; only the owner can edit.
- **New organizations.** `ceoProvisionEvents` (`apps/server/src/ceo/provision.ts`) writes `DEFAULT_CEO_POLICY` in `CeoEnabled`. It is called from three places: organization creation (`commands/invitations.ts:462`), and two data migrations for existing organizations (`data-migrations/ceo-builtin.ts`, `data-migrations/orgs.ts`). It also runs when a retired CEO is replaced.
- **Who reads the policy.** The CEO engine reads `env.ceo.policy`: `engine.ts:464` (evaluatePolicy), `actions.ts:154-167, 356, 429` (deskMode, delegated, card.cancel) and the limits. `snapshot.ts:245` and `brief.ts:228/317` read `ceo.policy`. All of these read the **stored** policy. No overlay exists.
- **Desk routing.** `createRoutingInterceptor` (`apps/server/src/ceo/routing.ts`) runs inside every append of `DeskItemCreated` / `QuestionRaised`. It holds non-urgent alerts for the CEO (`triage: { deadline }`) while the CEO is active and reachable. The owner's Desk query hides `triage = 'pending'`. `ceo/signals.ts` `releaseExpired` gives the item back to the owner at the deadline. This is the one central place where an item can be kept off the owner's Desk.
- **Stop-loss.** `apps/server/src/commands/stop-loss.ts`: `CEO_STOP_LOSS_ARBITRATIONS = 3` is used in `stopLossRoute` (route + 20-minute CEO hold) and in `ceoArbitrationRefusal`, which guards the CEO's answer (`actions.ts:147`) and move (`actions6.ts:87`). `stopLossBudget` and `platformFixBudget` compute the budget from the project setting plus extensions. The cap on **arbitrations** is where the switch applies. The budget formula does not change.
- **Approval steps.** `enterHumanStep` (`commands/approval.ts`) raises an `approval:approval_step` Desk item for the approver (`resolveApprover`, default `org_owner`). `decide()` needs a user with `mayDecide`, plus a passkey for merge-level items. **The CEO has no action that can approve a step.**
- **Merge gate.** `mergeGate` (`commands/finalize.ts:73`): `builderGatedForLanding` gives `approval`; the lean-team `hasOwnerApprovalStep` gives `none`; large or high-risk merges give `approval` unless a project switch waives them (`waived`, `waived_high_risk`). `ownerApprovalLapse` re-asks the step when the branch moved.
- **DevOps approvals.** `commands/devops.ts:~1500` raises `approval:devops` items. It auto-approves only merge-conflict resolutions in a card's worktree (`autoApprovalEvents`, `projectWaivesMergeApproval`). Items raised because a local switch is off (`blockedSwitch`) are the computer's own safety settings. `reservedKeyOfDesk('approval','devops')` returns `devops_destructive` for **every** DevOps approval. The class `devops.approve` exists in the policy but **no CEO action uses it**.
- **Environment problems.** These are hard-coded to the owner in two places: the CEO answer guard (`actions.ts:137`) and the agent chain (`escalation.ts:187, 497`).
- **Desk levels.** `packages/shared/src/desk/levels.ts` classifies sub-kinds as `secret_access`, `grant`, `spending`, `deletion`, and so on. Note: `repo_create` is `secret_access`, `vault_conflict` is `deletion`, `budget_paused` is `spending`, `devops` and `definition` are `grant`.
- **Overlap.** GWP-353 (rework cap, the same `stop-loss.ts`) is at finalize now. Run `aom git merge-main` before touching `stop-loss.ts`. GWP-387 touches `queries/desk.ts`; this design does not need to change that query (held items are already hidden).

### 2.2 Conflicts inside GW2-07, and how they are settled

1. **Section 6 "other owner-reserved" table vs section 5.** The table hands `repo_create` (Desk level `secret_access`), `vault_conflict` (`deletion`) and `budget_paused` (`spending`) to Ada at Hands-off and Check-ins. Section 5 requires a test that "no `secret_access`, `spending` or `deletion` Desk sub-kind is resolvable by Ada". **Settled: section 5 wins.** These three keys are not touched by the overlay in this card, so they stay the owner's at every level. It is the stricter reading, and it changes nothing for anyone today. I ask the owner to confirm (non-blocking question).
2. **Card requirement 5 ("the owner-reserved list always reaches the owner") vs GW2-07 section 6** (Hands-off delegates `finalize_merge`, `definition_approval`, `completion_action`, `outbound`, `taste_rules`). The design wins. The list that always reaches the owner is the **always-yours** list of section 5: `HARD_NEVER`, the reserved keys `production_deploy`, `release_publish`, `mass_cancel` and `devops_destructive`, and every `secret_access` / `spending` / `deletion` Desk sub-kind. This is `ALWAYS_YOURS` in the code (section 4.1).
3. **Grant-level items vs switch 7.** Section 5 says grant requests stay the owner's, but switch 7 hands DevOps approvals (`devops`, level `grant`) to Ada, and switch 6 hands `definition` (`grant`) to her. **Settled:** grant-level items stay the owner's unless a switch names them: `devops` (7), `definition` (6), `recipe_approval` (8). Platform grant requests, workstation holds and local steps, standing orders, CEO permissions and gates always stay the owner's.

### 2.3 Open owner questions of GW2-07 section 11: what this build uses

- Q1 default: **a**. New organizations start at Check-ins with design approval, hiring and release to production at "Ask me".
- Q2 level change: **a**. Stricter hand-set switches are kept; looser ones go back unless kept. The pure helper is built here and the sheet in GWP-417.
- Q3 sensitive code: **a**. Add the eleventh kind `sensitive_code`: Ada at Hands-off, owner at Check-ins and Hands-on. Without it, every Check-ins owner would silently lose the GWP-20 high-risk approval, and adding the kind later would change the stored schema. It is listed as a proposal in GW2-07 7.1 (`+ 'sensitive_code' if open question 3 is yes`), so it is not an invented kind. Ask the owner to confirm (non-blocking).
- Q4 extensions: **a**. Ada arbitrates up to 6 times; after that she may only cancel or split.
- Q5 go with recommendations at Hands-off: **a**. The preset is on at Hands-off. This card only **stores** the flag. Lifting recommendations in `evaluatePolicy` is GWP-419's work (its title owns it).
- Q6: **a** for `repo_empty` and `main_branch_unset` (they stay the owner's). Leftover test containers stay the owner's too, because they are `deletion` (section 5 wins).
- Passkey on loosening (7.2, GW2-06 Q4c): the API asks for the same explicit confirmation as a delegation (`confirmDelegation`). The passkey ceremony belongs to the Settings and setup screens (GWP-417/418). Passkey rules on owner approvals do not change.

## 3. Options compared

**A. Where the level lives.**
- (a) An optional `involvement` block in `CeoPolicySchema`, with an overlay applied at check time (GW2-07 7.1). One source of truth, the same version, audit and owner-only save, and no SQL migration for the setting.
- (b) A separate settings table. This is refused by the card constraint and the design.

**Chosen: (a).**

**B. How the switches reach the non-policy mechanisms.**
- (a) Each mechanism calls one server helper `involvementSwitch(db, orgId, kind)`, which reads the effective switch.
- (b) Each mechanism keeps its own copy of the level. That duplicates and drifts.

**Chosen: (a), as GW2-07 7.1 names it.**

**C. How "Ada decides" works for items that land on the Desk today (approval steps, DevOps approvals, environment problems, section 3 prompts).**
- (a) The system decides on Ada's behalf at once, without the CEO. This is simple and deterministic, but nobody judges the item. It is right only where the decision is already made by the review and nothing is judged: merges after a full review.
- (b) The routing interceptor holds the item for Ada (off the owner's Desk), and Ada answers it with a CEO action that goes through `evaluatePolicy`, the limits, the audit and undo. She recommends to the owner when she is unsure (GW2-06 2). This is faithful to "Ada decides inside today's guards".

**Chosen:**
- (a) only for the large and high-risk **merge gate**. Section 3 says merges are "reported, not asked", and the full review already ran: the same path as today's project waiver.
- (b) for everything else.

Approval steps and DevOps approvals each need one new CEO action. The architect review of designs before Ada approves (GW2-07 follow-up 2) stays a follow-up. In this card Ada reviews the design herself.

**D. Scope of switches 8 (recipes) and 9 (release to test).** Both need new mechanisms: a CEO recipe-approval action with a production-change classifier, and `releasedBy: owner` read by level. Neither is in this card's acceptance criteria. **Chosen:** store them and map their policy part (desk modes) in the overlay. The mechanisms go to a follow-up card, suggested on the backlog. Until then, those items still reach the owner at every level.

## 4. Design

### 4.1 Shared: `packages/shared/src/ceo/involvement.ts` (new), exported from the CEO index

```ts
export const INVOLVEMENT_LEVELS = ['hands_off', 'check_ins', 'hands_on'] as const;
export const INVOLVEMENT_KINDS = [
  'design_approval', 'finish_without', 'budget_extension', 'environment_problem', 'card_cancel',
  'hiring', 'devops_outside', 'recipe_approval', 'release_test', 'release_production', 'sensitive_code',
] as const;
export type InvolvementLevel = (typeof INVOLVEMENT_LEVELS)[number];
export type InvolvementKind = (typeof INVOLVEMENT_KINDS)[number];
export type SwitchValue = 'ada' | 'owner';

export const INVOLVEMENT_PRESETS: Record<InvolvementLevel, Record<InvolvementKind, SwitchValue>> = {
  hands_off: { design_approval: 'ada', finish_without: 'ada', budget_extension: 'ada', environment_problem: 'ada',
    card_cancel: 'ada', hiring: 'ada', devops_outside: 'ada', recipe_approval: 'ada', release_test: 'ada',
    release_production: 'owner', sensitive_code: 'ada' },
  check_ins: { /* as hands_off except */ design_approval: 'owner', hiring: 'owner', sensitive_code: 'owner', release_production: 'owner', /* … rest 'ada' */ },
  hands_on: { /* every kind 'owner' */ },
};
export const GO_WITH_RECOMMENDATIONS_PRESET: Record<InvolvementLevel, boolean> = { hands_off: true, check_ins: false, hands_on: false };

export const InvolvementSchema = z.preprocess(fillMissingKindsFromPreset, z.object({
  level: z.enum(INVOLVEMENT_LEVELS),
  kinds: z.record(z.enum(INVOLVEMENT_KINDS), z.enum(['ada', 'owner'])),   // complete after preprocess
  handSet: z.array(z.enum(INVOLVEMENT_KINDS)).default([]),
  goWithRecommendations: z.boolean().default(false),
}).superRefine((v, c) => { if (v.kinds.release_production === 'ada') c.addIssue({ … 'release to production is handed to Ada only by delegating release_publish / production_deploy' }) }));

export const involvementPreset = (level, goWith = GO_WITH_RECOMMENDATIONS_PRESET[level]): Involvement;
export const NEW_ORG_INVOLVEMENT = involvementPreset('check_ins');
export const involvementOf = (p: CeoPolicy): Involvement => p.involvement ?? involvementPreset('hands_on'); // absent = hands_on
export const effectiveSwitch = (p: CeoPolicy, k: InvolvementKind): SwitchValue;   // release_production: 'ada' only when release_publish is delegated
export const switchBasis = (p, k): 'switch' | 'level';                            // 'switch' when k ∈ handSet
export function applyInvolvement(p: CeoPolicy): CeoPolicy;
export function changeLevel(cur: Involvement | undefined, level: InvolvementLevel, keepLooser: InvolvementKind[]): Involvement; // GW2-07 7.2
export function involvementRoute(p: CeoPolicy, kind: string, subkind: string | null | undefined, facts?: { approvalStage?: string; highRisk?: boolean; devopsSwitchItem?: boolean }): 'owner' | 'ada' | 'report';
export function involvementReservedKey(p: CeoPolicy, kind: string, subkind: string | null | undefined): OwnerReservedKey | null; // reservedKeyOfDesk, minus section-3 finalize_merge at hands_off/check_ins
export const ALWAYS_YOURS_RESERVED = ['production_deploy', 'release_publish', 'mass_cancel', 'devops_destructive'] as const;
export const NEVER_ADA_DESK_LEVELS = ['secret_access', 'spending', 'deletion'] as const;
export const SECTION3_SUBKINDS = [ci_blocked, flaky_suite, regression_loop, handoff_check_broken, test_environment, run_stop_timeout,
  submodule_pin, conflict_unresolved, conflict_set_aside, main_merge_skipped, large_merge, finalize_failed, pr_review_timed_out_twice];
export const REPORT_ONLY_SUBKINDS = [conflict_attempt, branch_cleanup, pr_notice, regression_target_mismatch];
```

Use the existing constants (`DESK_SUBKIND.*`, `PR_TIMED_OUT_TWICE_SUBKIND`, `'ci_blocked'` and so on) instead of string literals wherever a constant exists. Only `working_branch` is left out of `SECTION3_SUBKINDS`, because the existing delegation already covers it.

`CeoPolicySchema` gains `involvement: InvolvementSchema.optional()`. `DEFAULT_CEO_POLICY` does **not** get it, so the defaults stay as they are for the identity test, for reset and for the UI's "defaults". Avoid an import cycle: put the schema in `involvement.ts` and import it into `policy.ts`, or keep everything in `policy.ts`. The builder decides.

**`applyInvolvement(p)` overlay table.** The overlay is pure, and it never touches `HARD_NEVER`, `limits`, `minConfidence` or `ALWAYS_YOURS_RESERVED`. For **hands_on with no hand-set switch** it returns `p` itself (identity). For any other input it starts from `clonePolicy(p)`. "Ada" sets the classes to `decide` and the desk keys to `decide`, and adds the keys to `delegated`. "Owner" sets them to `recommend` and removes the keys. **An explicit `never` in the stored policy always wins and is left as it is.**

| Kind | classes | desk keys | delegated keys |
| --- | --- | --- | --- |
| design_approval | `card.approve_step` (new class, see 4.4) | — | — |
| finish_without | — | — | `finalize_merge` |
| budget_extension | — | — (server cap, 4.5) | — |
| environment_problem | — | — (server guard, 4.6) | — |
| card_cancel | `card.cancel` | — | — (never `mass_cancel`) |
| hiring | `agent.retire` | `approval:definition` | `definition_approval` |
| devops_outside | `devops.approve` | — | — (never `devops_destructive`) |
| recipe_approval | — | `alert:recipe_approval` | — |
| release_test | — | `alert:deploy_release` | — |
| release_production | — | — | — (overlay never touches it) |
| sensitive_code | — (merge gate and approve-step, 4.4) | — | — |

Level-only rows (GW2-07 section 6, second table), with no switch:
- `completion_action`: delegated at hands_off and check_ins.
- `outbound` and `taste_rules`: delegated at hands_off only.
- `card.approve_step`: `decide` at hands_off and check_ins, because approve-step serves section 3 merges as well. The action's own guard decides per step (4.4).
- `repo_create`, `vault_conflict`, `budget_paused`, `working_branch` and `manual_qa`: **not touched**. See 2.2 for the first three. `working_branch` keeps today's default, and `manual_qa` stays as it is.

Hand-set switches apply on top of the level preset, because `kinds` is the stored truth and `level` only labels it. So `applyInvolvement` reads `kinds`, not the preset. Hands-on with a hand-set "ada" (the owner's own choice) is therefore honoured. The identity guarantee holds whenever `kinds` equals the hands_on preset.

**`involvementRoute(p, kind, subkind, facts)`:** the single place that decides where an item goes.
- `'owner'` when:
  - the level is hands_on with no "ada" switches, or
  - the sub-kind's Desk level (via `deskLevelOf` or `DESK_SUBKIND_LEVEL`) is in `NEVER_ADA_DESK_LEVELS`, or
  - `reservedKeyOfDesk` is in `ALWAYS_YOURS_RESERVED`, or
  - it is a grant-level sub-kind not named by a switch, or
  - it is a sub-kind kept by GW2-07 section 3 (`not_pushed`, `saved_work`, `leftover_containers`, `devops_card_worktree`, `repo_empty`, `main_branch_unset`).
- `'report'` for `REPORT_ONLY_SUBKINDS` at hands_off and check_ins.
- `'ada'` for `SECTION3_SUBKINDS` at hands_off and check_ins.
- Otherwise by kind:

| Item | Governing switch |
| --- | --- |
| `approval_step` with `facts.approvalStage === 'design_gate'` | `design_approval` |
| `approval_step` at the lean-team `owner_approval` step | `sensitive_code` when `facts.highRisk`, else section 3 (level) |
| `environment_problem` | `environment_problem` |
| `stop_loss`, `tester_loop` | `budget_extension` |
| `requirement_gap` | `finish_without` |
| `definition` | `'owner'` in this card: the CEO has no action that approves a role or workflow definition (`approval:definition`, raised in `commands/designer.ts:469`), so holding it would only delay it. The overlay still maps `hiring` (`agent.retire`, the `definition_approval` delegation). The approve action is part of the follow-up for switches 8 and 9 |
| `approval:devops` | `devops_outside`, but `'owner'` when `facts.devopsSwitchItem` (a local safety switch item) |
| `recipe_approval` | `recipe_approval` |
| `deploy_release` | `release_test` |

### 4.2 Server: reading the switch

- `loadCeo` (`ceo/state.ts`) adds `effectivePolicy: applyInvolvement(policy)` to `CeoState`.
- `makeEnv` (`ceo/engine.ts`) builds `env.ceo` with `policy: ceo.effectivePolicy` and `storedPolicy: ceo.policy`. Every existing `env.ceo.policy` reader in the engine and the actions (engine.ts:464, actions.ts:154-167, 356, 429) then sees the effective policy without further edits.
- `snapshot.ts:245` and `brief.ts:228/317` switch to `ceo.effectivePolicy`, so Ada's brief tells her what she may now decide. Add one line to the brief: "Your owner chose <level>: you decide <kinds at ada>; these still go to the owner: <kinds at owner>; always yours: …".
- Updates, routes and `withNewClasses` keep the **stored** policy.
- New `apps/server/src/ceo/involvement.ts`:
  - `involvementSwitch(db, orgId, kind): Promise<'ada' | 'owner'>`: `'owner'` unless `ceoActive(db, orgId)`; otherwise `effectiveSwitch(ceo.policy, kind)`.
  - `involvementLevelOf(db, orgId)`: the same rule.
  - A paused CEO, a disabled CEO or no CEO all mean "owner" (GW2-07 2, "If Ada is paused or cannot run").

### 4.3 Routing: keeping items off the owner's Desk

In `createRoutingInterceptor` (`ceo/routing.ts`), before today's rules, for every `DeskItemCreated` / `QuestionRaised` whose org's CEO holds (active and reachable): compute `involvementRoute(effectivePolicy, kind, subkind, facts)`. The facts come from the payload: `data.design` or stage for approval steps, `data.highRisk` (set by `enterHumanStep`), and whether a DevOps item is a local switch item.

- **`'ada'`.** Hold it, even when it is blocking or pinned: `triage: { deadline: now + INVOLVEMENT_HOLD_MINUTES, involvement: '<kind or section3>' }`. Use 120 minutes, as a named constant in shared next to `REPORTER`. Ada is woken by it as with other held items; the builder checks `wakes.ts`.
- **`'report'`.** Let the item be created, and append in the same batch a system `DeskItemResolved` (`dismissed`, note "Handled by the team") plus an `InvolvementDecisionTaken` with `section: 'handled'` (4.7).
- **`'owner'`.** Today's rules, unchanged.

Storing the hold:
- Payload: add `involvement?: string` to the `triage` object of both event schemas (`packages/shared/src/events/desk.ts`).
- Projection: a new column, `desk_items.held_for text NULL`, in migration `apps/server/migrations/3057_involvement.sql` (the next free number at build time). The same migration creates the decisions table (4.7).

Releasing the hold:
- `releaseExpired` keeps working by deadline.
- Add a sweep step, `releaseInvolvementHoldsWithoutCeo`: an involvement hold of an org whose CEO is paused, disabled or unreachable is released to the owner at once, with the note "Ada is not available: you decide".
- The stop-loss's own hold (`stopLossRoute`) uses `INVOLVEMENT_HOLD_MINUTES` instead of `CEO_STOP_LOSS_HOLD_MINUTES` when `budget_extension` is `ada`.

Ada may act on held section 3 items even when they are blocking or pinned. Extend the guards in `triage` and `resolveNotice` (`actions.ts:345-350, 420-424`): when `item.held_for` is set, `dismiss` and `resolve` are allowed for blocking and pinned alerts, with a required note, which goes into the report's "why". Use `involvementReservedKey` in place of `reservedKeyOfDesk` at the three prepare sites (`actions.ts:175, 357, 430`).

### 4.4 Workflow approval steps and the merge gate

**Merge gate** (`commands/finalize.ts`):
- `MergeGate` gains `'waived_involvement'`. In `mergeGate`, after the `builderGatedForLanding` and `hasOwnerApprovalStep` checks, where today's code would return `'approval'`:
  - a high-risk merge returns `'waived_involvement'` when `involvementSwitch(db, card.org_id, 'sensitive_code') === 'ada'`;
  - a large merge returns it when the level is hands_off or check_ins (section 3), through `involvementLevelOf`, which already folds in "CEO active".
- `builderGatedForLanding` stays `'approval'`: the owner asked for that agent explicitly.
- `gateWaiver` returns `'involvement'` and `waiverText` reads "merged without asking you: your involvement level lets Ada and the team merge reviewed work".
- The finalize path that handles `waived` / `waived_high_risk` also appends `InvolvementDecisionTaken` (section `decided`, matter `sensitive_code` or `section3:large_merge`, change `{ kind: 'card_diff', cardId }`, `reversible: false`).
- `ownerApprovalLapse` is unchanged.

**Approval steps** (`commands/approval.ts`):
- `enterHumanStep` adds `highRisk: isHighRisk(card)` to the Desk item's `data`.
- Split `decide()` into the owner path and a shared core, `applyApprovalDecision(tx, card, ap, stage, def, decision, { byUserId, actor, note, viaCeoAgentId? })`. The core contains everything from the outcome resolution onwards, plus the two stale checks.
- The owner path keeps `lockApprovalCard` (`mayDecide`) and the passkey check exactly as they are.
- `ApprovalDecided` gains optional `byAgentId` and `involvement: true`.

**New CEO action `approve-step`** (class `card.approve_step`; add it to `ACTION_CLASSES`, `CLASS_LABEL` "Approve or send back a card at an approval step", and `DEFAULT_CEO_POLICY.classes` as `recommend`, so Hands-on is unchanged). Params: `{ card, decision: 'approve' | 'send_back', note }`.

`prepare` refuses when:
- the card is not at an open approval step, or
- the resolved approver is not the organization Owner (a starter's or a member's step is their own request), or
- `involvementRoute(...)` for this step is not `'ada'`. In that case it returns `deskMode: 'recommend'`, so the engine recommends to the owner rather than refusing.

Otherwise it sets `prepared.involvement = { matter, basis }`. `execute` runs the core with the CEO as actor, `byUserId = env.owner.id` (the decision is taken on the owner's behalf, as other CEO actions do) and `viaCeoAgentId`. It needs no passkey; GW2-07 risk 1 accepts this. Ada's undo is not offered (`inverse: null`), because approvals cannot be undone (GW2-07 4.3).

### 4.5 Stop-loss caps (`commands/stop-loss.ts`)

- Add `INVOLVEMENT_STOP_LOSS_ARBITRATIONS = 6` and `ceoArbitrationCap(db, orgId)`: 6 when `involvementSwitch(…, 'budget_extension') === 'ada'`, else `CEO_STOP_LOSS_ARBITRATIONS` (3).
- `stopLossRoute` uses the cap:
  - Below the cap: today's CEO hold (with the involvement hold time when `ada`).
  - At the cap with `owner`: the owner decides, as today.
  - At the cap with `ada`: the item is still held for Ada, with the note "Ada arbitrated N times: she cancels or splits the card".
- `ceoArbitrationRefusal(db, cardId, subkind, orgId)` (new `orgId` argument; both callers have `env.orgId`) uses the cap. With `ada` at the cap, it refuses the extension-granting answer, dismissal and move, with the text "you gave this card 6 extensions already: cancel it (card.cancel) or ask the BA to split it (card.create_via_ba), or recommend to the owner".
- If `card_cancel` is `owner`, Ada's cancel becomes a recommendation on the Desk. That is correct: only that kind reaches the owner.
- `stopLossBudget`, `platformFixBudget` and `AGENT_STOP_LOSS_EXTENSIONS` (no CEO) do not change.
- The tester loop (`tester_loop`) uses the same cap.

### 4.6 Environment problems and DevOps approvals

- **Environment problems.** In `actions.ts:137`, refuse only when `involvementSwitch(…, 'environment_problem') === 'owner'`; otherwise set `prepared.involvement`. The agent-chain rules in `escalation.ts` stay as they are: the item still goes to the Desk route, and the interceptor holds it for Ada.
- **DevOps approvals** (`commands/devops.ts`):
  - Mark each `approval:devops` item at creation with `data.destructive = isDestructiveDevopsRequest(data)` (new, in `packages/shared/src/devops/index.ts`; reuse the word lists of `blockedSwitch` and `RISKY_WORDS`: delete, rm, drop, wipe, destroy, force, reset --hard, prune, truncate, sudo, uninstall, production, live) and with `data.localSwitch = true` for the items raised by `blockedSwitch` or `switchOnly`.
  - `reservedKeyOfDesk('approval', 'devops')` keeps returning `devops_destructive`. The new `involvementReservedKey` returns `null` for a non-destructive DevOps item when `devops_outside` is `ada`.
  - New CEO action `approve-devops` (class `devops.approve`), params `{ item, decision: 'approve' | 'reject', note }`. It refuses local-switch items ("each computer's safety settings stay the owner's"). A destructive item is recommended to the owner (reserved `devops_destructive`). `execute` resolves through the same function the owner's Desk approval uses (the builder finds it in `commands/devops.ts`), with `resolvedBy` set to the CEO agent and the note.
  - No change to the runner: `Runner.noteDevopsApproval` only reads the outcome, and the runner's local `devopsRequests` and ceiling are never set from the server (GW2-07 risk 3).

### 4.7 The decision record (for GWP-419)

New event `InvolvementDecisionTaken` on the CEO stream (`packages/shared/src/events/ceo.ts`):

```ts
{ decisionId: uuid, orgId, projectId?: uuid, cardId?: uuid,
  section: 'decided' | 'handled',
  matter: InvolvementKind | `section3:${string}` | OwnerReservedKey,
  basis: 'level' | 'switch' | 'go_with_recommendations' | 'handover',
  level: InvolvementLevel,
  what: string (≤300), why: string (≤1000),
  subject: { kind: string, id: string, label: string },
  actionId?: uuid, deskItemId?: uuid,
  change?: { kind: 'card_diff' | 'commit' | 'pull_request' | 'design_report', cardId?: uuid, sha?: string, url?: string },
  reversible: boolean }
```

The projection writes table `involvement_decisions` (same migration, indexed on `(org_id, created_at)`), which GWP-419 reads.

Emitters:
1. **Engine.** In the CEO engine, after a **decided** action, emit the event when `prepared.involvement` is set **or** `evaluatePolicy(env.ceo.storedPolicy, …)` with the same input would not have been `allow`. The second test catches every policy-overlay decision (card.cancel, agent.retire, definition, finalize_merge, completion_action and so on).
   - `what`: `def.describe(params, prepared)`. `why`: `rpc.reason`.
   - `basis`: `switchBasis` (or `'level'` for section 3 matters).
   - `actionId` links to `CeoActionTaken`. `reversible` = the action stored an inverse.
   - `change` for approve-step: `{ kind: 'design_report' | 'card_diff', cardId, sha: ap.sha }`.
2. **Merge gate** (4.4).
3. **Report-only items** (4.3), with `section: 'handled'`.

GWP-419 adds `go_with_recommendations` as a basis when it lifts recommendations.

### 4.8 API: read, write, reset, new organizations

**Read.** `GET /api/ceo/policy` already returns the stored policy, so `involvement` comes with it. Also return `effective: applyInvolvement(policy)` and `involvement: involvementOf(policy)` (the hands_on preset when the block is absent), so the Settings card can show both without logic in the browser. Admins read, members get 403, as today.

**Write: `updateCeoPolicy`.** It validates through `CeoPolicySchema`. In addition, it works out **loosening**:
- a switch going from `owner` to `ada` in the effective switches,
- `goWithRecommendations` going from false to true,
- the level moving towards hands_off.

Loosening without `confirmDelegation` is refused with 409 `involvement_unconfirmed` ("Giving Ada more freedom needs your confirmation: <labels>"). The payload records `confirmedInvolvement: [...]` next to `confirmedDelegation`. Tightening saves straight away (G6). Owner-only, the version bump and the `CeoPolicyChanged` audit are unchanged. The UI cards call `changeLevel` (shared) to build the block they send.

**Reset: `resetCeoPolicy`.** It restores the defaults but **keeps the stored `involvement` block**. GW2-07 8.2: choosing a level is the reset, and a reset must not silently move an existing org from hands_on to check_ins.

**New organizations.** `ceoProvisionEvents(…, { newOrg: true })` writes `policy: { ...DEFAULT_CEO_POLICY, involvement: NEW_ORG_INVOLVEMENT }`. Only `commands/invitations.ts:462` (organization creation) passes `newOrg`. Both data migrations, and the replacement of a retired CEO for an existing org, keep writing `DEFAULT_CEO_POLICY`, so existing orgs read as hands_on (GW2-07 7.3).

**Data migration.** None. The absent block means hands_on.

### 4.9 Files to change

| Area | Files |
| --- | --- |
| Shared | `src/ceo/policy.ts` (schema field, `card.approve_step` class); `src/ceo/involvement.ts` (new) and its exports; `src/events/ceo.ts` (`InvolvementDecisionTaken`, `CeoPolicyChanged.confirmedInvolvement`); `src/events/desk.ts` (`triage.involvement`); `src/events/cards.ts` or wherever `ApprovalDecided` lives (`byAgentId`, `involvement`); `src/devops/index.ts` (`isDestructiveDevopsRequest`); `src/api/*` for the GET policy response (`effective`, `involvement`) |
| Server CEO | `ceo/state.ts`, `ceo/engine.ts` (`makeEnv`, decision event), `ceo/involvement.ts` (new), `ceo/routing.ts`, `ceo/signals.ts` (release without CEO), `ceo/actions.ts` (environment guard, held-item triage, `involvementReservedKey`), `ceo/actions6.ts` (refusal `orgId`), new action file or an existing `actions*.ts` for `approve-step` and `approve-devops` (register them in the registry), `ceo/brief.ts`, `ceo/snapshot.ts`, `ceo/commands.ts` (loosening confirmation, reset keeps involvement), `ceo/provision.ts` (`newOrg`), `routes/ceo.ts` (GET response) |
| Server work | `commands/stop-loss.ts`, `commands/finalize.ts` (`mergeGate`, waiver, decision event), `commands/approval.ts` (core split, `highRisk` data), `commands/devops.ts` (item data flags, resolve by CEO), `commands/invitations.ts` (`newOrg`), `projections/ceo.ts` and `projections/desk.ts` (new table and column) |
| Migration | `apps/server/migrations/3057_involvement.sql` (`desk_items.held_for`, `involvement_decisions`) |
| No change | `platform-team/stop-loss.ts`, `stopLossBudget`, `ownerApprovalLapse`, `devops-routing.ts` auto-approval, the runner, `queries/desk.ts` (held items are hidden already) |

## 5. Tests (map to acceptance criteria)

**Shared** (`packages/shared/test/ceo-involvement.test.ts`):
1. **Identity.** `applyInvolvement(DEFAULT_CEO_POLICY)` and `applyInvolvement(<customized policy with nevers, delegations, edits>)` deep-equal the input for absent involvement and for an explicit hands_on preset.
2. **Per level × per kind.** For each level, and for each of the 11 switches set to `ada` and to `owner`, assert the classes, desk keys and delegated keys of the effective policy from the overlay table. Assert that an explicit `never` survives.
3. **Always yours (table-driven).** For every level × every combination of the 11 switches (2^11 = 2048, cheap) × goWithRecommendations on and off:
   - `evaluatePolicy` returns `deny` for every `HARD_NEVER` class;
   - the effective `delegated` contains none of `ALWAYS_YOURS_RESERVED` unless the stored policy had them;
   - `involvementRoute` gives `'owner'` for every sub-kind whose Desk level is `secret_access`, `spending` or `deletion`, for the kept section 3 sub-kinds, and for `ship_release` / `release_failed`;
   - `release_production` is `owner` unless `release_publish` is delegated.
4. **Routing.** `involvementRoute` for every `SECTION3_SUBKINDS` and `REPORT_ONLY_SUBKINDS` entry at each level.
5. **Helpers.** The schema refuses `release_production: 'ada'`. `changeLevel` keeps stricter hand-set switches and drops looser ones unless they are kept (GW2-07 7.2).

**Server unit and DB tests:**
6. **Migration and new org** (`involvement-storage.test.ts`): a new organization through the invitation path has `involvement.level = 'check_ins'` with the three kinds at owner. An org provisioned through `ceo-builtin` or `orgs` has no block, and `GET /api/ceo/policy` reports hands_on.
7. **API** (extend `ceo-policy-reset.test.ts` or a new file):
   - The owner can read, update and reset. Loosening without confirmation gives 409 `involvement_unconfirmed`; tightening saves. Reset keeps the block.
   - An admin can read but not write (403). A member gets 403 on GET.
   - `CeoPolicyChanged` carries `confirmedInvolvement`.
8. **Stop-loss** (`involvement-stop-loss.test.ts`):
   - `budget_extension = owner`: the 4th stop-loss goes to the owner's Desk.
   - `ada`: arbitrations 4 to 6 are held for Ada. The 7th is held and Ada's "go on" answer is refused, while her cancel is allowed.
   - With `card_cancel = owner`, the cancel becomes a Desk recommendation.
9. **Approval steps** (`involvement-approval-step.test.ts`):
   - `design_gate` with `design_approval = ada`: the item is held, Ada's `approve-step` moves the card on, and a decision event is written. With `owner`: the item is on the owner's Desk and `approve-step` is a recommendation.
   - The lean `owner_approval` step at hands_off and check_ins (section 3), and the high-risk card under `sensitive_code` ada and owner.
   - A starter-approver step is refused for Ada.
10. **Merge gate:**
    - Large and high-risk at hands_off give `waived_involvement` plus a decision event.
    - Check-ins: large is waived; high-risk is `approval`.
    - A paused CEO gives `approval`. `builderGatedForLanding` stays `approval`.
11. **DevOps** (`involvement-devops.test.ts`):
    - `devops_outside = ada`: a non-destructive approval is held and Ada's `approve-devops` resumes the request.
    - A destructive one becomes a recommendation on the owner's Desk.
    - A local-switch item is never held.
    - With `owner`: the Desk as today.
12. **Environment problem:** the answer guard is lifted only with `ada`.
13. **Section 3:**
    - Each section 3 sub-kind is held at hands_off and check_ins and on the Desk at hands_on.
    - Report-only notices are closed with a `handled` event.
    - The kept sub-kinds still reach the Desk.
    - An involvement hold is released to the owner when the CEO is paused.
14. **Decision events:** each Ada decision above writes `InvolvementDecisionTaken` with what, why, basis and change, and the projection row exists.

**Integration** (`involvement-hands-off-flow.test.ts`, using `helpers/pipeline.ts`, `helpers/ceo.ts` and `act`):
- **Run 1.** A large, high-risk card at hands_off goes through intake, design gate, build, review, a stop-loss past 3, a non-destructive DevOps approval, finalize and merge. Ada's decisions are driven with `act(...)`. Assert zero owner Desk items open or created for the card (except none from `ALWAYS_YOURS`) and zero owner-actor events.
- **Run 2.** The same flow with `design_approval` set back to `owner`: only the design-gate item reaches the owner's Desk, and everything else is as in run 1.

Typecheck, lint and the existing suites must stay green. The existing tests of `stopLossRoute`, `mergeGate` and CEO routing run on orgs without the block, so hands_on keeps them unchanged.

## 6. Risks

- **Many readers of the policy.** Swapping in the effective policy in `makeEnv` covers the engine in one place. Missing a reader only means a too-strict answer (the stored policy is always stricter or equal at hands_on), never a too-loose one.
- **The interceptor runs in every Desk append.** Load the CEO policy once per org per append (the cache is already there) and keep `involvementRoute` pure.
- **Passkey-level items answered by Ada without a passkey** (GW2-07 risk 1). This is accepted by the design. Confirmation is asked when freedom is given (`involvement_unconfirmed`), and every such decision is recorded.
- **A long hold delays a blocking item if Ada is slow.** The 120-minute deadline, and the release when the CEO is unavailable, keep an answer coming.
- **Switches 8 and 9 are stored but not yet acted on.** At every level the owner is still asked for recipe approvals and test releases until the follow-up lands. Say so in the handoff; it is not a regression.
- **GWP-353** changes `stop-loss.ts`. Run `aom git merge-main` before building.

## 7. Follow-ups (not in this card)

- Recipe approval by Ada (CEO action plus production-change classifier), `releasedBy: owner` read by level for non-production targets (switches 8 and 9), and a CEO action that approves role and workflow definitions (switch 6, `approval:definition`). Suggested on the backlog.
- An architect reviews designs before Ada approves (GW2-07 follow-up 2).
- Ada answers workstation holds (GW2-07 follow-ups 3 and 5).
- Lifting recommendations for "go with your recommendations", and the report sections: GWP-419.
