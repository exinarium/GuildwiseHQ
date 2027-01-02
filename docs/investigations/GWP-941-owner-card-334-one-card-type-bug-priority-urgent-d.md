# Every crew carries a card from Spec to Done (small crews stuck in Planning)

Base: `release/guildwise2.0` at `e592b3b62`.

## 1. The question

A project created from Ada's plan with the crew **Solo builder** (BA, builder, reviewer) gets the standard `code`
workflow (the newest, v9). Its cards sit queued in Planning for ever and nothing tells the owner why. The card asks for:

- one rule for which role takes each step for a given crew;
- the dispatcher using that rule when a step is claimed;
- a notice when a card still waits for a role nobody on the project has;
- a one-line note on the plan screen;
- stuck projects moving on after the update without owner action.

## 2. Findings

### 2.1 How a step is claimed today

- The dispatcher matches roles in SQL: `eligibility().role` in `apps/server/src/dispatcher/candidates.ts:128`.
  An agent may take a stage when:
  - its `role_key` equals the stage role (`stageRoleSql`: `claim_role`, or `tester` for a tests-only build), **or**
  - its role equals `workflow_stages.fallback_role` **and** the organization has no active agent of `claim_role`
    that may work the project (`allowed_project_ids IS NULL OR project ∈ list`).

  Everything is evaluated at claim time. Nothing is stored on the project.
- `RoleDefinition.claimableStages` / `roleClaimsStage` are **not** used by the dispatcher. Only the workflow validator
  (`workflows/validate.ts:184`) and variants use them.
- `fallbackRole` is a single string. It is copied into `workflow_stages.fallback_role` when a workflow version is
  registered (`projections/catalogue.ts`). Built-in versions register **once per (key, version)**, so editing a built-in
  definition does **not** change stored rows or cards already pinned to a version. Coffee Corner's cards are pinned to `code` v9.
- The board already asks "could anyone ever take this card?" with the dispatcher's own clauses
  (`queries/workability.ts`, `judge()`). With nobody hired it returns
  `blocked: "Not workable: no <role> is hired for this project ... Hire a <role>."` plus `hire: {roleKey, seniority}`.
  `WorkabilityWarning.tsx` renders it on the board tile and the card page, with a `workability-hire` link to
  `/agents?hire=<role>&projectId=…`. So requirement 4 (board and card) is mostly there. Only the text and the Desk item are missing.
- Desk notices: `raiseDeskNotice` / `upsertDeskNotice` / `closeDeskNotice` (`delivery/notices.ts`) keep one open item per
  `subjectKey`. `commands/project-skills-notice.ts` is the per-project model.
- The dispatcher runs its passes every 10 s (`dispatcher.ts:165`). Sub-passes go through `this.safely(...)`.

### 2.2 Walk of the path per crew (code v9, which a new code project gets)

| Stage (claim role, declared fallback) | Solo (ba, builder, reviewer) | Product (+architect, tester) | Full (+builder2, writer) |
|---|---|---|---|
| planning (planner → architect) | **nobody** | architect | architect |
| investigate (architect, `when designNeeded`, default **true** from `defaults.designNeeded`) | **nobody** | architect | architect |
| design_review (architect, only when `designReview`) | skipped (flag never set without a 2nd architect) | same | same |
| build (builder) | builder | builder | builder |
| pre_review (pre_reviewer → reviewer) | reviewer | reviewer | reviewer |
| review / merge_review (reviewer, senior) | reviewer | reviewer | reviewer |
| test (tester, no fallback) | **nobody** | tester | tester |
| docs (writer, `when docsNeeded`) | **nobody** | **nobody** | writer |
| finalize (ba, senior) | ba | ba | ba |
| qa_steps (tester → ba, `when qaAgent`) | ba | tester | tester |

The other workflows a new project can get come from `plan-catalogue.ts` (`workflowKey` of the Built with option):

- `research` (researcher, checker);
- `feed` (scout, curator);
- the business `enquiry` workflow (`front_desk` prepare, then a human approve).

The bootstrap `crew` step (`bootstrap/engine.ts:317`) always hires the chosen **code** preset, so **every preset is stuck on
every no-code workflow**. Nobody can take `research`, `factcheck`, `scan`, `curate` or `prepare`. That is the gap requirement 3 asks to find.

### 2.3 Role permissions matter

A stand-in has to be able to do the step:

- the **reviewer** is read/shell, cannot commit and has no browser, so it cannot run Playwright or write E2E specs as a tester must;
- the **BA** is read/shell/web and cannot commit;
- the **builder** can edit and commit the whole worktree.

The brief and the runner already switch behaviour on `agent.roleKey === 'tester'`: test services, E2E write globs,
browser, retest events (`runner-gateway/brief.ts` ~801–1108, `dispatcher/claim.ts:382`, `apps/runner/src/sandbox/test-services.ts`,
`apps/runner/src/testing/environment.ts`). A reviewer that only "claims" the test step under its own role would fail it.

## 3. Options

**A. A small workflow for Solo-type crews** (no planning/design/test, or a reviewer test step).
- Rejected.
- Cards already pinned to v9 do not recover without moving them between workflow versions.
- Hiring a tester later needs a workflow change, which breaks requirement 2.
- It does not help Product (docs) or the no-code workflows.
- It is one more built-in to maintain.

**B. Make `fallbackRole` a list in the workflow definitions.**
- Rejected.
- Stored versions are immutable, so the change reaches only a new `code` v10. Stuck v6–v9 cards stay stuck (requirement 6)
  unless there is a re-pin migration.
- Research, feed and business need new versions too.

**C. One stand-in rule in shared code, applied at claim time to every built-in workflow and its variants (chosen).**
- The workflow's declared `fallbackRole` keeps working exactly as today.
- After it comes a code-level, ordered list of stand-in roles per stage role.
- A stand-in shift runs **as the stage role** (instructions and permission profile), so it can really do the step.
- Design steps are skipped, not stood in, when the project has no architect.
- Every version already stored, and every stuck card, picks this up on the next dispatcher pass. Hiring the real role
  later takes over on the next claim because the chain stops at the first hired role. No setting is written anywhere.

## 4. Design

### 4.1 The one rule: `packages/shared/src/crews/staffing.ts` (new, exported from `crews/index.ts`)

```ts
/** Who stands in for a stage role that nobody on the project has, in order. Built-in workflows and their variants only. */
export const STAND_INS: Readonly<Record<string, readonly string[]>> = {
  planner: ['architect', 'ba'],        // architect = today's declared fallback, then the BA writes the planning note
  pre_reviewer: ['reviewer'],          // today's declared fallback
  tester: ['reviewer'],                // the test step; qa_steps keeps its declared BA first
  writer: ['builder'],                 // docs
  researcher: ['architect', 'ba'],
  checker: ['reviewer'],
  scout: ['ba'],
  curator: ['ba'],
  front_desk: ['ba'], follow_up_assistant: ['ba'], compliance_officer: ['ba'], operations_analyst: ['ba'],
};
/** Stages skipped (not stood in) when nobody of the role is on the project. */
export const SKIPPED_WITHOUT = { architect: 'designNeeded' } as const;
/** Stage roles whose worker must not be the card's builder. */
export const BUILDER_GUARDED_ROLES = ['reviewer', 'pre_reviewer', 'tester', 'checker'] as const;

export type Taker = { role: string; via: 'own' | 'fallback' | 'stand_in'; actsAs: string | null };

/** claimRole, the declared fallbackRole, then STAND_INS[claimRole] (built-in-derived workflows only), deduplicated. */
export function claimChain(stage: Pick<Stage,'claimRole'|'fallbackRole'>, builtInDerived: boolean): Taker[];
/** The first role of the chain that is hired, or null. `actsAs` = the stage role for a stand_in, else null. */
export function whoTakes(stage, hired: ReadonlySet<string>, builtInDerived: boolean): Taker | null;
/** Walks every path of `def` (simulatePath) for every combination of its boolean `when` fields, with the design skip applied. */
export function crewCoverage(def: WorkflowDefinition, hired: ReadonlySet<string>): CrewCoverage; // {gaps, standIns, skipped}
/** One line for the plan screen, or null when the crew needs no stand-in beyond the workflow's declared fallbacks. */
export function crewCoverageLine(crew: CrewPreset, def: WorkflowDefinition): string | null;
```

Rules:

- **Chain order.** A role at position *i* may claim only while no active agent that may work the project has any role at
  positions 0..*i*-1. This generalises today's SQL clause.
- **Built-in-derived** means the card's workflow version has a built-in key (`code`, `research`, `feed`, the business keys
  from `BUILTIN_WORKFLOWS`) or a `base_key` among them (project variants). Custom workflows get only their own declared
  `fallbackRole`. This keeps requirement 4's "custom workflow with no fallback" case real.
- **Tests-only builds.** Stand-ins apply only when the stage role is `st.claim_role` itself: a tests-only build (stage role
  `tester` through `stageRoleSql`) gets no stand-in.
- **`actsAs`.**
  - A **stand-in** (from `STAND_INS`, not the declared fallback) works the shift as the stage role. The brief carries
    `roleKey = stage role`, that role's instructions and core rules, and that role's default permission profile, still
    limited by the agent's own `repoIds` and `riskTiers`.
  - Declared fallbacks (architect plans, reviewer pre-reviews, BA writes QA steps) keep running as their own role, exactly
    as today, so crews with all roles see no change.
- **Design skip.** `designStepPossible(hired)` is `hired.has('architect')`. Without an architect the `designNeeded` stages
  are skipped for every card that is not investigation-only. `design_review` and `design_gate` follow their own skip paths
  (flags unset) to `build`.

Plan lines produced (exact words for the tests):

- Solo / code: `Solo builder: no architect, so no design step; the BA plans, the reviewer also tests and the builder writes the docs.`
- Product / code: `Product crew: no writer, so the builder writes the docs.`
- Full / code: none.
- Solo / research: `Solo builder: no researcher or fact checker, so the BA researches and the reviewer checks the facts.`
  (built the same way from the role names; the builder keeps the generator small: "no X[, Y], so <who does what>").

### 4.2 Dispatcher: `apps/server/src/dispatcher/candidates.ts`

- Replace the `role` clause with one generated from `STAND_INS`. The values are constants, written into the SQL as literals,
  never user input. One helper `roleHiredSql(role)` holds today's NOT EXISTS body.

  ```sql
  st.kind = 'agent' AND (
    stageRole = A.roleKey
    OR (st.fallback_role = A.roleKey AND NOT hired(st.claim_role))                       -- today, unchanged
    OR (stageRole = st.claim_role AND builtInDerived(c) AND <A.roleKey is STAND_INS[st.claim_role][i]>
        AND NOT hired(st.claim_role) AND NOT hired(st.fallback_role) AND NOT hired(STAND_INS[..][0..i-1])))
  ```

  Generate it as `CASE st.claim_role WHEN 'planner' THEN (...) ... ELSE false END`.
  `builtInDerived(c)` = `EXISTS (SELECT 1 FROM workflow_versions wv WHERE wv.id = c.workflow_version_id AND (wv.key = ANY('{…}') OR wv.base_key = ANY('{…}')))`.
- New clause `builderGuard` in `eligibility()`, added to `CANDIDATES_SQL` and to the workability `AGENTS_SQL` columns
  (as `builder_guard_ok`):

  ```sql
  (stageRole NOT IN ('reviewer','pre_reviewer','tester','checker')
   OR (c.stage = 'test' AND c.investigation->>'testsOnly' = 'true')
   OR NOT EXISTS (SELECT 1 FROM shifts s JOIN workflow_stages ps ON ps.workflow_version_id = c.workflow_version_id
                   AND ps.stage_id = s.stage
                  WHERE s.card_id = c.id AND s.kind = 'card' AND s.agent_id = A.id AND ps.claim_role = 'builder'
                    AND s.outcome IS DISTINCT FROM 'rejected'))
  ```

  `excluded_agent_ids` is cleared when a review is approved (`projections/cards.ts:766`), so today nothing keeps a builder
  out of Test. Roles differ today, so behaviour only changes where an agent of another role stands in.
  - Exception: the tester who wrote a tests-only change (`aom design --tests-only`) still runs those tests. Without it every
    tests-only card on Product or Full (one tester) would stall. Flagged as decision D2.
- `reserveHolderCanTake` needs nothing. The group hold is for builders only.

### 4.3 Claim and the shift's acting role: `dispatcher/claim.ts`, `runner-gateway/brief.ts`, `commands/shifts.ts`

- In `claim()`, after `isCandidate`, compute `actingRole`: the stage role when the agent holds the claim as a stand-in.
  Use the same chain in TypeScript: `whoTakes` with the project's hired roles, loaded by one query.
  - Put it in the claim event payload as `actingRole?: string`. It is optional, so older events project as today.
  - Project it into a new nullable column `shifts.acting_role`. This needs a migration, which runs automatically at startup; no manual step.
- One helper, `effectiveRoleKey(shift, agent) = shift.acting_role ?? agent.role_key`. Use it where a card shift's behaviour
  depends on the role:
  - `brief.ts`: `roleKey` in the agent block; role instructions via `loadRole(effective)`; permissions, where an acting shift
    gets the acting role's default `permissions` with the agent's `repoIds` and `riskTiers`; the tester/builder branches at
    ~801, 813, 877, 938–956, 1108 and `TEST_SERVICE_ROLES`;
  - `claim.ts:307` (group build) and `claim.ts:382` (`e2eRetestEvents`);
  - `commands/shifts.ts` wherever an outcome is checked or built from `agent.role_key` (for example the second-reviewer query at ~605).

  The runner needs no change: it reads `msg.agent.roleKey` and `permissions` from the brief.
  The builder greps `role_key` in `brief.ts`, `claim.ts` and `shifts.ts` and uses the effective role on card shifts only.
  Chat, BA tasks and consultations stay as they are.
- The shift and activity line say it: "Edsger (reviewer) tests this card: no tester on this team."
  Add it as a `cardMessage` at claim when `actingRole` is set.

### 4.4 No design without an architect: `commands/cards.ts`, `commands/spec-card.ts`, shift outcome handling

- `architectFlags(def, project, req, hasArchitect)`: without an architect and not investigation-only, return
  `designNeeded: false` and mark the card with `fields.designSkippedNoArchitect = true`.
  Callers: `createCard` (cards.ts:331) and the BA spec (spec-card.ts:431). `hasArchitect` uses the same hired-role query as
  the claim (`projectHiredRoles(tx, orgId, projectId)` in a new `dispatcher/staffing.ts`). This meets AC 3: the BA can no
  longer record "design needed" on such a project.
  - The BA brief (`ba-task-brief.ts` / spec brief) gets one sentence: "This project has no architect: do not mark cards as
    needing a design."
- **The decision point is when a card would enter a `designNeeded` stage.** Where a card shift's outcome is resolved
  (`resolveOutcome` in `commands/shifts.ts`) and before `skipInactive`, set:

  ```
  effective designNeeded = investigationOnly ? true
                         : hasArchitect ? (designNeeded || designSkippedNoArchitect)
                         : false
  ```

  When this differs from the stored value, append the normal card-field change (the event `cards.ts:550` uses for
  `changes.designNeeded`, actor system) in the same transaction and resolve with the new view. Two results:
  - an architect hired before a card leaves Planning designs that card (requirement 2);
  - an architect retired later makes the next cards skip design.
- Investigation-only cards are never skipped. Without an architect they wait at Investigate and show the 4.6 notice.
- `workflowHasDesignReview` / `design-approval.ts` need nothing: the review stage is only set when a second architect exists.

### 4.5 Stuck cards move on by themselves: `dispatcher/staffing.ts` → `staffingPass(ctx)`

Add the pass to `dispatcher.ts` next to `testingPass`, wrapped in `this.safely('staffing', …)`. It runs every 10 s, and at
startup with the first pass.

1. **Design recovery.** Cards `status='queued' AND claim_id IS NULL` at a stage whose definition has
   `when.field = 'designNeeded'`, not investigation-only, in a project with no architect. Set `designNeeded = false`
   (`designSkippedNoArchitect = true`) and move the card on along the skip path: resolve from the stage with the skip rules,
   with a system `StageCompleted`-style move like the server uses for skipped stages. Builder: reuse the existing
   "server moves a card" helper the test deploy or `design_gate` skip uses. Cards only move forward; no step that was passed runs again.
2. Cards at planning, test and docs need **no** action. The new role clause lets the BA, reviewer or builder claim them on
   the next pass. This covers the seven Coffee Corner cards.
3. **Desk notice** (4.6).

### 4.6 "Nobody on this team does that": board, card page, Desk

- **Shared:** `workabilityNobodyText(roleName)` → `Waits for an ${roleName}: nobody on this team does that`
  (with "a" or "an" by the first letter). Put it in `packages/shared/src/api/board.ts` next to `Workability`.
- **`queries/workability.ts` `judge()` step 1** (`agents.length === 0`). The agents query already uses `E.role`, so stand-ins
  count as takers. Return:

  ```ts
  { ok: false, level: 'blocked', reason: workabilityNobodyText(role), hire, nobody: true }
  ```

  Add `nobody?: true` to the `Workability` schema. The other verdicts (seniority, tiers, second reviewer) keep their text,
  so `e2e/tests/workability.spec.ts` still holds.
  - Add step 0: a card whose `builder_guard_ok` is false for every agent is reported as
    `Waits for a <role> who did not build it: hire one` with the same `hire`.
- **Web `WorkabilityWarning.tsx`.** When `nobody` is set, the link label is `Hire` (test id stays `workability-hire`).
  It opens the existing Hire form prefilled through `hireUrlFor`. After hiring, the board refetches and the notice goes.
  Board tile and card page already render this component (`BoardView.tsx:215`, `CardDetail.tsx:348`).
- **Desk (in `staffingPass`).**
  - Find the projects with at least one open card whose `nobody` verdict holds. One SQL: queued, unclaimed, agent stage,
    and no active agent in the project may claim it by role with the chain clause.
  - Per project, the subject key is `unstaffed_step:<projectId>` and the subkind is a new `DESK_SUBKIND.unstaffedStep`.
    Raise it with `upsertDeskNotice`, asked by the system (the CEO line the Desk shows for system alerts):
    - title: `${key}: cards wait for ${nameList(roles)}: nobody on this team does that`;
    - body: names the count and tells the owner to hire, with the Hire link `/agents?hire=<role>&projectId=…`;
    - data: `{projectId, roles, cardIds}`.
  - Keep the title stable: roles only, no counts. `upsertDeskNotice` then changes nothing while the same roles wait, so the
    Desk gets no repeat items.
  - When no card waits any more (the role was hired, or the cards moved or were cancelled), call `closeDeskNotice(key)`.
  - The 10 s tick meets "within one minute".

### 4.7 Plan screen: `apps/web/src/pages/new-project/PlanView.tsx`

- Under the crew picker, render `crewCoverageLine(crew, workflowForPlan(plan))` in one muted line
  (`data-testid="plan-crew-coverage"`). Render nothing when it returns null.
- `workflowForPlan` goes in shared `plan-catalogue.ts`:
  `getBuiltinWorkflow(builtWithOption(chosen)?.workflowKey ?? 'code')`.
  The server default for a new code project is the newest `code`; confirm in `createProjectIn` and use the same key.
- It updates live when the crew or the stack changes.

### 4.8 Help text

`apps/web/src/help/articles/organizations-and-roles.md`: add a short "Small crews" paragraph. It says who stands in for
which role, that design is skipped without an architect, that hiring the role takes over on the next card, and that the
builder never reviews or tests its own card.

## 5. Decisions for the owner's assistant (recommendation first)

- **D1. Stand-ins work with the stage role's permissions.**
  - What it means: a reviewer standing in for the tester gets the tester's browser, E2E write paths and commit for that one shift.
  - Recommend: **yes**. Without it the reviewer cannot run the E2E tests, so the AC cannot be met. The plan line tells the
    owner "the reviewer also tests" before anything is hired.
  - The alternative: a test step that only reads and reports, without a browser, is a weaker test.
- **D2. Tests-only exception to the builder guard.**
  - What it means: the tester who wrote a tests-only change still runs it at Test.
  - Recommend: **keep the exception**. Otherwise Product and Full lose tests-only cards, a regression the card forbids.
- **D3. Docs stand-in is the builder, not the BA.**
  - Why: the builder already edits and commits. The BA is read-only and would need a permission widening.
  - The card allows either.
- **D4. The owner direction in the planning note** ("small crew only offered with a workflow whose steps it can do";
  Desk exits "take the smaller workflow or hire").
  - Superseded: with option C every offered crew can carry every offered workflow, so no smaller workflow exists to switch to.
  - The Desk item offers Hire.
  - A server check of crew against workflow on approve, hire or retire becomes the 4.6 pass: it reports within a minute and
    needs no extra gate.
  - Recommend: accept as is. A follow-up can add a hard gate if wanted.

## 6. Risks

- **SQL generation.** The role clause is built from constants. Unit-test the generated SQL for one chain, and keep
  `candidates.ts` and `workability.ts` on the same `eligibility()` (they already share it).
- **Full crew behaviour must not change.**
  - Full has every role in `STAND_INS` values except planner and pre_reviewer. Those resolve through their declared
    fallbacks exactly as now, and `actingRole` stays null.
  - Cover it with a regression test (T1 and T8): Full on code gives the same takers as today, and no shift gets `acting_role`.
- **Org-wide agents** (`allowed_project_ids IS NULL`) count as hired for every project, as the current fallback does.
  The notice and the plan line follow the same rule.
- **The brief touches many `role_key` branches.** Miss one and a reviewer testing would not get test services. T2 asserts the
  brief of a stand-in test shift has `roleKey 'tester'`, `browser: true` and the E2E globs.
- **No-code workflows on code crews.** The stand-ins make them workable. Whether the plan should hire a research crew is a
  product question outside this card; raise a backlog suggestion.

## 7. Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| 1 Every preset × workflow × switches has a claimer | 4.1 `crewCoverage` over `BUILTIN` code (newest), research, feed, enquiry | **T1** `packages/shared/test/crew-coverage.test.ts`: loops every `CREW_PRESETS` × `workflowForPlan` of every Built with option × every combination of the workflow's boolean `when` fields (designNeeded, docsNeeded, qaAgent, manualQa, ownerApproval, designGate, designReview). It walks `simulatePath` and asserts `whoTakes` is non-null for every active agent step and that no guarded step's taker is `builder`. Message: `crew=<id> workflow=<key>@<v> switches=<json> step=<id>: nobody`. Also snapshot the three plan lines. |
| 2 Solo, code: BA plans, no design, reviewer tests, docs by builder | 4.2, 4.3, 4.4 | **T2** server test with the mock runtime (`apps/server/test/small-crew-flow.test.ts`): hire the Solo crew on a project, file a card with docs on, and drive claims and outcomes to Done. Assert the claimer role per stage, that `acting_role` = tester on the test shift and its brief has `roleKey 'tester'`, and that no investigate shift exists and `design_needed` is false. |
| 3 No "design needed" without an architect | 4.4 `architectFlags` | T2, plus a unit test of `architectFlags` (hasArchitect false → false, investigation-only still true). |
| 4 Builder never reviewer or tester | 4.2 `builderGuard` | **T3** unit test of the SQL via `isCandidate`: an agent with a build shift on the card is refused at pre_review, review and test; the tests-only exception holds. T1 checks the static chain. |
| 5 Product, docs on | `STAND_INS.writer` | T1 (Product × docsNeeded) and a T2 variant with the Product crew. |
| 6 Hire later takes over, nothing stored | chain evaluated at claim; 4.4 decision point | **T4**: Solo project with card A past Test, then hire a tester. Card B's test is claimed by the tester and card A is unchanged. Separately, hire an architect while card C is in Planning: C goes to investigate. Assert no project row changed. |
| 7 Notice and Hire on board and card | 4.6 | **T5** `workability.ts` unit test (`nobody`, text); web component test `WorkabilityWarning` (label "Hire", href). Browser spec (new, tester): tile and card page show the text, Hire opens the form prefilled, and the notice goes after hiring. |
| 8 One Desk item per project, closes | 4.6 `staffingPass` | **T6**: custom workflow, stage role `auditor`, no fallback, three queued cards. After one pass exactly one open desk item with `unstaffed_step:<project>`; a second pass adds none; hire an auditor, pass again, and it is closed. |
| 9 Plan line | 4.7 | **T7** web component test of `PlanView`: Solo and Product show the line, Full shows none. |
| 10 Stuck cards go on | 4.5 | **T8**: seed cards queued at planning and at investigate on a v9 project with a Solo crew (the Coffee Corner case). Run one dispatcher pass: the BA claims planning, and the investigate card moves to build without a shift. |

Regression: the existing `dispatcher`, `claim`, `workability`, `design-approval*`, `manual-qa`, `journey` and desk suites
stay green. Full crew takers are unchanged (T1 and T8 assert it).

## 8. Files

- **shared:**
  - `crews/staffing.ts` (new), `crews/index.ts` (export);
  - `projects/plan-catalogue.ts` (`workflowForPlan`);
  - `api/board.ts` (`Workability.nobody`, `workabilityNobodyText`);
  - the desk subkind constant;
  - tests.
- **server:**
  - `dispatcher/candidates.ts` (role clause, `builderGuard`);
  - `dispatcher/staffing.ts` (new: `projectHiredRoles`, `staffingPass`, design recovery, desk notice);
  - `dispatcher/dispatcher.ts` (register the pass);
  - `dispatcher/claim.ts` (`actingRole`);
  - claim event schema and shifts projection, plus a migration for `shifts.acting_role`;
  - `runner-gateway/brief.ts`, `commands/shifts.ts` (effective role; the design decision point);
  - `commands/cards.ts`, `commands/spec-card.ts` (`architectFlags`);
  - `queries/workability.ts`;
  - the BA brief sentence.
- **web:** `components/WorkabilityWarning.tsx`, `pages/new-project/PlanView.tsx`, `help/articles/organizations-and-roles.md`.
- **runner:** none.

Existing E2E specs need no change. `e2e/tests/workability.spec.ts` asserts the second-reviewer text, which is kept.
