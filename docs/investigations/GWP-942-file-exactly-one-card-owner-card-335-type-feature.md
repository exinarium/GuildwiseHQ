# How many people each role needs: crew size per role, independence, growth and reuse

Base: `release/guildwise2.0` at `e592b3b62`. Builds on the design and code of GWP-941
(`docs/investigations/GWP-941-owner-card-334-one-card-type-bug-priority-urgent-d.md` on its branch;
`packages/shared/src/crews/staffing.ts`: `STAND_INS`, `claimChain`, `whoTakes`, `crewCoverage`, `crewCoverageLine`,
`workflowSwitches`, `switchCombinations`, `BUILDER_GUARDED_ROLES`; `plan-catalogue.ts`: `workflowForPlan`;
`dispatcher/candidates.ts`: the chain role clause and `builderGuard`). This card is blocked on GWP-941 (dependency) and
must not start building before it has merged.

## 1. The question

GWP-941 makes any crew able to carry a card (stand-ins). This card decides **how many** people each role gets:

1. a per-role count with a one-line reason in the new-project plan, never below a minimum the server derives from the workflow;
2. pre-review and final review by different people when the team allows it, and never self-review or self-test;
3. Ada adds one person to a role when the numbers show a need, and quotes them;
4. a workflow gap is enough evidence for a hire, and the approved plan crew does not count against Ada's limits;
5. reuse of people already in the organization before hiring;
6. capacity in plain words, with "they take turns" when the team is bigger;
7. the owner edits the count per role and setup staffs exactly that;
8. the user guide.

## 2. Findings (code as it is)

### 2.1 Crew and plan
- `packages/shared/src/crews/index.ts`: three presets of fixed `slots` (Solo 3, Product 5, Full 7), `seatNeed` a hand-set
  number (1, 3, 5), `CrewRoleKey` limited to six code roles. No planner, no pre-reviewer in any preset.
- The plan (`projects/plan.ts`) stores only `crew: { preset, reason }`. `AdaPlanAnswerSchema` has the same. `completePlan`
  runs **on the runner** (`apps/runner/src/plan/plan.ts`), so an older runner keeps sending preset-only plans.
  `planFromStarter` always picks `product`.
- The plan screen (`PlanView.tsx`) shows `CrewPicker` (preset radios) and `AiPlanCard` (`AGENTS_AT_ONCE(min(seatNeed, seats))`,
  `CREW_WANTS(seatNeed)` when over). `PlanDraftDto.computers` has only `{id, name}`; the computer's shift limit is not on it.
- Setup: `bootstrap/spec.ts` `specFromPlan` copies `crewId`; `bootstrap/engine.ts:317` calls `hireCrewIn` for the preset
  **as the owner user** (not a CEO action). The handover step needs a BA among `facts.agentIds`.

### 2.2 Ada's hiring limits
- `ceo/actions2.ts` `hireChecks`: role check, model cap, **`hireEvidenceMissing`** (HR recommendation, BA signal, or a
  `tester_bottleneck` desk item), then `maxHiresPerDay` (counts `ceo_actions` rows `agent.hire|agent.scale`, decided, done,
  last 24 h), `maxCeoHiredActive` (active agents named in the result of such actions), `maxAgentsPerRolePerProject`
  (`roleCountOn`), `budgetBlock`.
- `hire-crew` passes `total = preset.slots.length` to the day limit, so Ada can never hire a Product crew (5 > 2).
- The bootstrap crew is hired by the owner user and therefore already outside both counts. Nothing records what the
  owner approved, so a later Ada hire that only *completes* that crew (a member retired, a setup hire failed) counts
  like an extra hire.
- Existing test `apps/server/test/crews-ceo.test.ts` "holds the crew back when its total passes the day limit" must keep passing.

### 2.3 Pre-review and review
- `code` v6–v9: `pre_review` (claim `pre_reviewer`, fallback `reviewer`) → `StageCompleted` → `review` (claim `reviewer`, senior).
- `projections/cards.ts`: `ReviewRequested` sets `excluded_agent_ids` to {original builder, last agent}; the
  `StageCompleted` projection (line ~944) **clears it to `{}`** when the card moves from `pre_review` to `review`. So with
  two reviewers and no pre-reviewer nothing stops the same reviewer from taking both steps, and with one reviewer it always does.
- GWP-941 adds `builderGuard` (a builder of the card never takes reviewer, pre_reviewer, tester or checker steps) and the
  "Waits for a reviewer who did not build it: hire one" workability verdict. Self-review and self-test are covered there.

### 2.4 Numbers the system already has (no new tracking)
- **Waiting time per stage**: `cards.queued_at` of queued, unclaimed cards at a stage (the tester bottleneck uses it:
  `dispatcher/bottleneck.ts` `testerBottleneckCheck`, `TESTER_BOTTLENECK_MINUTES`).
- **Busy share per person**: `hr/track-record.ts` `computeTrack` → `raw.shiftMs / raw.availableMs` over `HR_WINDOW_DAYS`
  (the HR "Utilisation" metric, already used by the `fire_idle` rule).
- **Busy now**: `cards.claimed_by_agent_id` + `claim_id` against `agents.capacity` (used by the bottleneck check).
- **Computer room**: `ctx.services.runners.get(ws).maxShifts` (the workstation shift limit in force, `queries/misc.ts`
  `shiftsDto`) and running shifts on it.
- **AI account room**: `queries/ai-capacity.ts` `aiCapacityForOrg(...).org` (seats known / unknown), and running shifts of
  the organization's agents (what `teamCapacity` calls `busy`).
- Ada already reads HR recommendations in her snapshot (`ceo/snapshot.ts:345`, `hr=<id> kind ...`) and cites them as
  hire evidence (`hr:<id>`). That is the channel for growth.

## 3. Options

**Crew model**
- A. Add more presets (a "Lean" one with planner and pre-reviewer). Rejected: still one fixed shape per workflow, no
  per-role counts, nothing for research/feed/office, no owner edit.
- B. **Per-role counts on the plan, computed from the workflow; presets become templates (chosen).** One shared function
  gives the minimum and the proposal for any workflow from GWP-941's walk, Ada may only raise it, the owner may change
  it, setup staffs the counts. The Team screen's "Hire a crew" keeps the three presets unchanged.

**Independence**
- A. Store the pre-reviewer on the card and exclude them. Needs a column and a migration, and stalls when that reviewer
  is the only one.
- B. **A claim-time clause from `shifts` (chosen)**, like GWP-941's `builderGuard`: at `review`, the agent who did the
  card's latest pre-review may not claim while another reviewer who may take it exists. Evaluated at every claim, so a
  reviewer hired or retired later changes it with nothing stored.

**Growth**
- A. A new Desk alert per role (copy of the tester bottleneck). Rejected: a second channel; Ada would still need evidence.
- B. **A new HR recommendation kind `add_to_role` (chosen).** It carries the numbers as metrics, Ada sees it in her
  snapshot and cites it as `hr:<id>`, the owner sees it on the HR page, and `hireEvidenceMissing` already accepts it.

**Limits**
- Raise the defaults: **not needed** (section 4.6). Exempt the approved crew by recording it on the project.

## 4. Design

### 4.1 Shared: `packages/shared/src/crews/sizing.ts` (new, exported from `crews/index.ts`)

```ts
export const PLAN_MAX_PER_ROLE = 5;            // plan schema cap per role (not Ada's limit)
export const PLAN_PARALLEL_ROLES = ['builder', 'researcher'] as const; // get 2 when 2+ first cards run side by side
export const GROW_WAIT_MINUTES = 30;           // a card waits this long for a busy role (with room) -> add_to_role
export const GROW_HOLD_CARDS = 2;              // one reviewer holds this many cards ...
export const GROW_HOLD_MINUTES = 15;           // ... for this long -> add_to_role
export const REUSE_MAX_BUSY_SHARE = 0.5;       // reuse a person whose busy share is below this

export interface CrewRole { roleKey: string; count: number; reason: string }
export interface CrewSizingInput {
  workflow: WorkflowDefinition;   // workflowForPlan(plan) (GWP-941)
  docs: boolean;                  // plan.crew.docs
  parallelFirstCards: number;     // plan.firstCards.length (see note)
}
/** Roles the workflow needs, 1 each, with the reason, in CREW_ROLE_ORDER. */
export function crewMinimum(i: Pick<CrewSizingInput,'workflow'|'docs'>): CrewRole[];
/** The server's proposal: the minimum plus a second builder/researcher when 2+ first cards run side by side. */
export function proposeCrew(i: CrewSizingInput): CrewRole[];
/** Ada's roles raised to the proposal: never below it, unknown roles dropped, counts capped at PLAN_MAX_PER_ROLE. */
export function raiseToProposal(ada: readonly CrewRole[] | undefined, proposal: readonly CrewRole[]): CrewRole[];
/** Roles below the minimum (for the owner's warning). */
export function belowMinimum(roles: readonly CrewRole[], min: readonly CrewRole[]): Array<{roleKey:string; min:number; have:number}>;
/** The preset as counts (Solo 3 roles x1, Product 5 x1, Full builder x2 ...): the template for old plans. */
export function presetRoles(p: CrewPreset): CrewRole[];
/** How many can work at once and whether they take turns. */
export function crewCapacity(team: number, seats: AiSeats, runnerSlots: number | null):
  { state: 'fits' | 'turns' | 'unknown'; atOnce: number | null; team: number };
```

**Minimum rule** (`crewMinimum`). Walk the workflow with GWP-941's `workflowSwitches` + `switchCombinations` +
`simulatePath`, with these switches fixed: `docsNeeded = docs`, `designReview = false` (a second architect is never a
minimum), `investigationOnly = false`, the workflow's `defaults` for the rest where given (code: `designNeeded: true`);
every other boolean switch takes both values. Each **agent** stage that is active on some path adds its **own**
`claimRole` with count 1 (no stand-ins: stand-ins are for crews below the minimum). Skip `devops` (hired with the
computer). Always add `ba` (it turns the first cards into cards at setup and files every card; the handover step needs it).

Expected results (these are the test table):

| Workflow (catalogue) | Minimum | Proposal with 1 / 2 / 5 first cards |
|---|---|---|
| code (newest, docs off) | ba, planner, architect, builder, pre_reviewer, reviewer, tester | builder 1 / 2 / 2 |
| code (docs on) | + writer | same |
| research | ba, researcher, checker | researcher 1 / 2 / 2 |
| feed | ba, scout, curator | unchanged |
| office (enquiry) | ba, the prepare role (`BUSINESS_PREPARE_ROLE.enquiry`) | unchanged |

The `pre_reviewer` and `reviewer` are different roles, so the proposal always has "at least one reviewer who is not the
pre-reviewer". The parallel count: plan first cards have no dependencies at plan time (the BA orders them later), so
`parallelFirstCards = firstCards.length`; the proposal gives `min(2, n)` to `PLAN_PARALLEL_ROLES`. Ada may propose more.

**Reasons** (one line, plain words; a table `ROLE_REASONS` with a generic fallback built from the stage labels,
`Does the ${labels} step.` so every workflow gets one):
- ba: `Turns what you say into cards and closes each one.`
- planner: `Looks at each card first and plans the work.`
- architect: `Designs each card before it is built.`
- builder 1: `Builds one card at a time.`; 2: `Your ${n} first cards can be built side by side.`
- pre_reviewer: `Checks each change first for the basics.`
- reviewer: `Reviews each change after the pre-review: a second pair of eyes.`
- tester: `Runs each change in a browser before you see it.`
- writer: `Writes the docs, because docs are on.`
- researcher 2 / checker / scout / curator: same pattern.

**Capacity** (`crewCapacity`): `atOnce = min(known seats, runnerSlots)` over the values that are known (`runnerSlots` is
the plan computer's shift limit; `null` = not known or unlimited). `turns` when `team > atOnce`, `unknown` when neither is
known. `seatCheck` and presets stay for the Team screen dialog.

**Presets** stop being the crew: `CrewRoleKey` becomes `string` (built-in role key) for `CrewRole`; presets keep their
slots (the Team screen's "Hire a crew" dialog, docs table and `hire-crew` action are unchanged) and are used as templates
only through `presetRoles`.

### 4.2 Plan schema: `projects/plan.ts`, `plan-from-starter.ts`, `plan-catalogue.ts`

```ts
export const PlanCrewRoleSchema = z.strictObject({
  roleKey: z.string().regex(/^[a-z_]{2,40}$/),
  count: z.number().int().min(0).max(PLAN_MAX_PER_ROLE),
  reason: z.string().trim().min(1).max(200),
});
crew: z.strictObject({
  preset: CrewIdSchema,                  // kept: Ada's shorthand and the template for old drafts
  reason: z.string().trim().min(1).max(300),
  roles: z.array(PlanCrewRoleSchema).max(20).optional(),   // the truth when present
  docs: z.boolean().optional(),          // default false
}),
```
- `planRules`: role keys must be built-in roles (`getBuiltinRole`) and unique; the reasons go into `planTexts` (secret check).
  A count **below** the minimum is allowed (owner override); it is not an error.
- `AdaPlanAnswerSchema.crew` gets the same optional `roles` and `docs`.
- `completePlan` (runner) and a new server-side `sizePlanCrew(plan)` (shared; idempotent) set
  `crew.roles = raiseToProposal(answer roles ?? presetRoles(preset), proposeCrew(...))`. The server calls `sizePlanCrew`
  in `applyPlanResult` and `directPlan`, so an **older runner's** preset-only plan is sized too (AC 4: raised, never below).
- `planFromStarter`: `roles = proposeCrew(...)`.
- `withBuiltWith` and a first-card add/remove re-size only while the owner has not touched the counts (keep a flag
  `crew.edited?: true` set by the web app when a stepper changes; when set, keep the owner's counts and only add the
  reason of a new minimum role at count 0 with the warning). Simpler alternative the builder may take: always keep the
  owner's counts and re-propose only on an explicit "Use Ada's numbers" link. Either is fine; the test is that a
  stepper change survives a save.
- Old drafts without `roles`: `specFromPlan` uses `presetRoles(preset)` (what the owner saw), the web app shows the same.

Runner prompt (`apps/runner/src/plan/instructions.ts`): tell Ada she may add
`"roles":[{"roleKey":"builder","count":2,"reason":"..."}]` and `"docs":true|false` under `crew`, only to raise counts,
and list the role keys of the chosen workflow. Update `mock-plans.ts`.

### 4.3 Plan draft DTO: staffing preview (reuse) and capacity

`api/project-plan.ts`:
```ts
PlanComputerSchema = z.object({ id, name, maxShifts: z.number().int().positive().nullable().optional() });
PlanStaffingSchema = z.object({ roles: z.array(z.object({
  roleKey, count, reuse: z.array(z.object({ agentId: z.uuid(), name: z.string(), everywhere: z.boolean() })),
  hire: z.array(z.string()),           // names the new people will get
})) });
PlanDraftDto.staffing: PlanStaffingSchema.nullable().optional()
```
`commands/project-plan.ts` `toDto`: `maxShifts` from the connection (`ctx.services.runners.get(ws)?.maxShifts`,
`null` for `UNLIMITED_SHIFTS` or offline without a setting, as `shiftsDto` does); `staffing = await planStaffing(db, ctx, org, plan)` when the plan is ready.

**`planStaffing`** (new `apps/server/src/commands/staffing-plan.ts`, used by the DTO and by setup):
For each role with count *n*, in this order, take up to *n*:
1. **org-wide people** of the role (`allowed_project_ids IS NULL`): they will work on the new project anyway
   (`everywhere: true`). If there are more than *n*, all of them are listed and the row says they work on every project.
2. **suitable people with time**: `status='active'`, not paused, not DevOps or CEO, `role_key` = role, a non-empty allowed list
   (an empty list is a manager's "benched" decision and is respected), workstation active and serving the organization
   with the agent's runtime available (`assertRuntimeFitsRole`/`reportedEnv`), busy share (`computeTrack` utilisation)
   `< REUSE_MAX_BUSY_SHARE`; lowest busy share first, the plan's computer first.
3. the rest are **new**: names from `crewNames` (board names for the code roles, else the pool).

### 4.4 Setup staffs exactly the counts: `bootstrap/spec.ts`, `bootstrap/engine.ts`, `commands/crews.ts`

- `BootstrapSpec`: add `crewRoles: z.array(z.strictObject({ roleKey, count })).optional()`. `specFromPlan` fills it from
  `plan.crew.roles ?? presetRoles(preset)`.
- Engine `crew` step: with `crewRoles` call **`staffProjectIn(ctx, tx, user, org, { projectId, workstationId, roles })`**
  (new, in `commands/crews.ts`); without it (a job started before the update) keep `hireCrewIn`.
- `staffProjectIn`: `planStaffing` again (people may have changed since the plan was shown), then in the same transaction:
  - reused with a list: append `AgentAllowedSet` with the list plus the project (a `setAgentAllowedProjectsIn(tx, ...)`
    split out of `setAgentAllowedProjects`, same checks);
  - new: `hireAgentIn` per person (same checks as today, `assertWithinLimit(..., 'agents', newCount)`, all or nothing);
  - append **`ProjectCrewApproved { projectId, roles: [{roleKey, count}], reusedAgentIds, hiredAgentIds, by }`**,
    projected into a new column `projects.approved_crew jsonb` (migration `30xx_project_approved_crew.sql`).
- Facts: `agentIds` = reused + hired (the handover finds the BA among them), new `reusedAgentIds` for the setup screen
  line ("Margaret and Edsger join from your team; Grace and Linus are new"). Extend `bootstrap/words.ts`.
- "Exactly": after setup, per role, (reused + hired) = count, except org-wide people above the count (4.3 step 1), which
  the plan showed beforehand.

### 4.5 Independence: `dispatcher/candidates.ts`, `dispatcher/claim.ts`, `queries/workability.ts`

New clause in `eligibility()` (in `CANDIDATES_SQL` and the workability `AGENTS_SQL` as `pre_review_guard_ok`):

```sql
preReviewGuard: `(c.stage <> 'review'
  OR ${A.id} IS DISTINCT FROM (SELECT s.agent_id FROM shifts s
        WHERE s.card_id = c.id AND s.kind = 'card' AND s.stage = 'pre_review' AND s.outcome IS DISTINCT FROM 'rejected'
        ORDER BY s.started_at DESC, s.id DESC LIMIT 1)
  OR NOT EXISTS (SELECT 1 FROM agents oa
        WHERE oa.org_id = c.org_id AND oa.status = 'active' AND oa.paused_at IS NULL AND NOT oa.is_devops
          AND oa.role_key = st.claim_role AND oa.id <> ${A.id} AND NOT (oa.id = ANY (c.excluded_agent_ids))
          AND (NOT st.senior_only OR oa.seniority = 'senior')
          AND (oa.allowed_project_ids IS NULL OR c.project_id = ANY (oa.allowed_project_ids))))`
```
- Two or more reviewers who may take the review: the pre-reviewer of this round never gets it (AC 5). One reviewer:
  the same person does both (the card must not stall).
- `reserveHolderCanTake` / affinity: add the same condition so a reservation never holds a review for the pre-reviewer.
- **Visible note** (AC 6): in `claim()`, when the claimed stage is `review` and the agent is the card's latest
  pre-review agent, add `cardMessage(..., 'Pre-review and review done by the same person: only one reviewer on the team.')`
  (skip when the same text is already the card's latest system message of this round). Self-review and self-test are
  refused by GWP-941's `builderGuard`; when that leaves nobody, the card shows GWP-941's
  "Waits for a reviewer who did not build it: hire one" notice. The builder adds the words to
  `packages/shared/src/api/board.ts` next to `workabilityNobodyText`: `SAME_REVIEWER_NOTE`.
- Workability: when every reviewer is refused only by `pre_review_guard_ok`, report
  `Waits for the other reviewer: the pre-reviewer does not do the final review` (info level, not blocked).

### 4.6 Ada's limits and the evidence rule: `ceo/staffing.ts`, `ceo/actions2.ts`, `ceo/snapshot.ts`

**Gap evidence** (R4a). `hireEvidenceMissing(env, { roleKey, projectIds })` also accepts `gap:<role>` when for every
project of the hire: the role is in `crewMinimum` of the project's current workflow (the project's `workflow_key`, newest
version; docs from `approved_crew.docs`, default false), **no** active agent of the role may work the project
(`roleCountOn = 0`), and the approved crew (when recorded) does not set the role to 0 (the owner's count wins). The
evidence string is stored on the `ceo_actions` row as today, so the hire "is recorded with that gap as its evidence".
`ceo/snapshot.ts` adds `## Staffing gaps` under `want('hr')`: `KEY: no tester (the Test step needs one) evidence=gap:tester`.

**Approved crew exemption** (R4b). New helper `planCrewShortfall(env, roleKey, projectId)` =
`approved count - roleCountOn` (0 when no approved crew). In `hireChecks(..., opts?: { planCrew?: boolean })` the two
org-wide limits (`maxHiresPerDay`, `maxCeoHiredActive`) are skipped when `planCrew`; `maxAgentsPerRolePerProject` and
`budgetBlock` run **exactly as before** (AC 9).
- `hire.prepare`: `planCrew = shortfall >= 1` for every project of the hire. `execute` writes `result.planCrew = true`.
- `hireCrewAction.prepare`: `planCrew` only when every role of the preset is within its shortfall; else unchanged
  (the existing "holds the crew back" test has no approved crew, so it still holds).
- `scale`: unchanged (extra hires count).
- `countHiredToday` and `ceoHiredActive` add `AND COALESCE(x.result->>'planCrew','false') <> 'true'` (`ceo_actions.result`
  is `jsonb NOT NULL DEFAULT '{}'`, migration 2000; `evidence` is jsonb too).
- The bootstrap setup is done by the owner user and never wrote `ceo_actions`; a test pins that it leaves both counts at 0.

**Defaults are not raised** (AC 16, R4c). Why: with the approved crew exempt, the only hires that count are growth hires.
`add_to_role` proposes one person per role per pressure episode and `maxAgentsPerRolePerProject` (3) caps each role, so a
normal project grows by 1-2 people over its first weeks; 2 a day and 6 active leave room for about three growing projects.
A raise would only matter for many projects at once, which is the owner's setting to change.

Removal: nothing changes. `scale` down, `unhire`, `fire` and the `fire_idle` rule stay as they are; the new rule never
proposes a removal (AC 11).

### 4.7 Growth: HR rule `add_to_role` in `hr/recommendations.ts`

`events/hr.ts` `RecommendationKind` += `'add_to_role'`. A project-level block after the per-agent rules:

For each active project P and each role R that takes a queued, unclaimed agent-stage card of P (taker computed in TS
with GWP-941's `whoTakes(stage, hiredRolesOfP, builtInDerived)`, so a reviewer standing in for the pre-reviewer counts as
the reviewer), skipping paused projects and cards with `retry_after` in the future:
- `people` = active agents of R that may work P; `busy` = those with claims >= capacity; `room` =
  (some workstation of those people has running shifts < `maxShifts`) AND (AI seats known with running < seats, or
  seats unknown and not every account limited);
- **Trigger A**: `people.length >= 1`, all busy, `room`, and the oldest card waits `>= GROW_WAIT_MINUTES`.
- **Trigger B** (R in `reviewer`, `pre_reviewer`): exactly one person, busy, `>= GROW_HOLD_CARDS` cards wait
  `>= GROW_HOLD_MINUTES` ("the same reviewer holds up several cards"), and `room`.
- Not when `people.length >= maxAgentsPerRolePerProject` of the org policy (a hire would be refused), nor for `tester`
  while an open `tester_bottleneck` item exists for P (that alert already asks), nor when `people.length = 0` (that is a
  gap: 4.6).
- Recommendation: id `add_to_role:<projectId>:<role>`, `roleKey` R, `action: { type: 'none' }` (Ada hires through `hire`),
  title `${KEY}: add a ${role}`, summary and metrics with the numbers:
  - `Waiting at ${stage label}`: `3 cards, the oldest 42 minutes`
  - `Busy share ${name}`: `86% over 14 days` (one line per person of the role)
  - `Computer ${name}`: `2 of 6 running`
  - `AI plan`: `2 of 5 busy` (or `not known`)
- `hire.execute` (and its `describe`): when the evidence is `hr:add_to_role:...`, the message appends those metrics
  ("Grace is hired (junior builder) for PAWS: 3 cards waited at Build, the oldest 42 minutes; Linus busy 86%; computer 2 of 6;
  AI plan 2 of 5."), and when the team is now bigger than `crewCapacity.atOnce`, adds "They take turns: N can work at the
  same time." (R6 for Ada's later hires). So Ada's note always quotes the numbers, whatever the model writes.
- The CEO instructions (the hire guidance in the CEO role prompt) get one line: "`add_to_role` and `gap:<role>`: hire one
  of that role for that project and cite it."

### 4.8 Plan screen: `PlanView.tsx`, new `components/crew/RoleCounts.tsx`, `crew/words.ts`

- The Team section replaces the preset radios with a per-role table (`data-testid="plan-crew-roles"`), one row per role
  (`plan-role-<roleKey>`): role title, a number stepper (`plan-role-count-<roleKey>`, 0..5), the reason line, and who:
  `Edsger (already on your team)` / `Edsger (works on every project)` / `new: Grace` (`plan-role-reuse-<roleKey>`,
  `plan-role-new-<roleKey>`), from `draft.staffing` (refreshes after each save).
- A `Docs` switch (`plan-crew-docs`) adds or removes the writer row.
- **Below the minimum** (`plan-crew-below-min`, warning style): `Fewer than this workflow needs: ` + GWP-941's
  `crewCoverageLine` for the counted roles (refactor it to take `{ name, roles: Set<string> }`), e.g. "no pre-reviewer,
  so the reviewer also pre-reviews". Start stays enabled.
- **Capacity line** (`plan-crew-capacity`), in the AI plan card: `CAN_WORK_AT_ONCE(n)` =
  `${n} people can work at the same time on ${computer} and your AI plan.`; when `turns`:
  `TAKE_TURNS(team, n)` = `Your team has ${team} people, so they take turns. It is slower, not more expensive.`;
  unknown: the current `SEATS_UNKNOWN_*` words.
- Summary line: `crewCountSummary(team, devops)` = `${team} people and ${devops}` (+ ` · they take turns`).
- GWP-941's `plan-crew-coverage` line becomes the below-minimum line (one line, not two).
- `CrewPicker`, `CrewHireDialog`, `AiPlanCard` for the Team screen keep their preset behaviour.

### 4.9 Docs

- `docs/USER-GUIDE.md`: section "Start a project" (Team row, line ~620) and "Hire the team" step (~650), the crews
  paragraph (~568-578) and the CEO limits paragraph (~1074, 4.22): per-role counts and reasons, the docs switch, the
  minimum warning, reuse ("already on your team"), the capacity line and taking turns, independence of pre-review and
  review and the same-person note, Ada's growth rule with its numbers, gap evidence, and that the approved crew does not
  count against Ada's limits while later hires do.
- `apps/web/src/help/articles/organizations-and-roles.md`: a short "How many people per role" paragraph next to
  GWP-941's "Small crews".
- `packages/shared/src/release/user-guide.ts` must still parse the guide (run its test).

## 5. Risks

- **Reuse widens an existing person's allowed list.** It is what R5 asks; the plan shows it before Start, and only
  people below half busy are taken. Benched people are never reused.
- **Org-wide people** may make a role larger than the owner's count; the plan says so in the row.
- **Independence can slow a card** when the other reviewer is busy. The clause only applies while another reviewer
  exists, the workability line explains the wait, and `add_to_role` trigger B covers a long hold.
- **Old runners** send preset-only plans; `sizePlanCrew` on the server sizes them.
- **Old drafts and jobs** without `roles` / `crewRoles` keep the preset path.
- **Bigger default crews** (9 people for code with docs) run into "take turns" on small AI plans. That is honest and the
  owner can lower counts; the warning and stand-ins (GWP-941) keep a smaller crew working.

## 6. Acceptance criteria -> design -> tests

| AC | Design | Test |
|---|---|---|
| 1 every workflow: count >= 1 where needed + reason | 4.1 `crewMinimum`, reasons | **T1** `packages/shared/test/crew-sizing.test.ts`: for every `BUILT_WITH_OPTIONS` workflow (`workflowForPlan`) x docs on/off x first cards 1, 2, 5: every minimum role has count >= 1 and a non-empty reason; table of 4.1 |
| 2 code: planner, pre-reviewer, separate reviewer, tester; writer only with docs | 4.1 | T1 (code rows) |
| 3 1 -> 1 builder; 2 or 5 -> >= 2, with reason | 4.1 `proposeCrew` | T1 |
| 4 Ada never below minimum | 4.2 `raiseToProposal`, `sizePlanCrew` | **T2** `plan.test.ts`: `completePlan` with roles below -> raised; without roles -> proposal; server `applyPlanResult` with a preset-only plan -> sized |
| 5 two reviewers: different people | 4.5 `preReviewGuard` | **T3** `apps/server/test/crew-independence.test.ts`: 2 reviewers, no pre-reviewer, 4 cards driven through pre_review and review: pre-review agent != review agent on each |
| 6 no self-review/test; note when too small | 4.5 + GWP-941 `builderGuard` | T3: 1 reviewer -> same person and the card thread has `SAME_REVIEWER_NOTE`; builder never claims review/test of own card (GWP-941 test kept) |
| 7 gap is evidence, recorded | 4.6 gap evidence | **T4** `apps/server/test/ceo-staffing-limits.test.ts`: project with no tester, `hire --evidence gap:tester` passes without HR/signal, the `ceo_actions` row holds `gap:tester`; a hire of a role the project has, with no evidence, is still refused; a role the approved crew set to 0 is refused with gap evidence |
| 8 approved crew exempt, later extra counts | 4.4 `ProjectCrewApproved`, 4.6 `planCrew` | T4: setup leaves `countHiredToday` and `ceoHiredActive` at 0; a fill-up hire within the shortfall does not count; then the 3rd extra hire in a day and the 7th active are refused |
| 9 budget and per-role limit unchanged | 4.6 (both still run) | existing `crews-ceo.test.ts`, budget and limit tests unchanged and green |
| 10 growth with numbers | 4.7 `add_to_role` | **T5** `apps/server/test/hr-add-to-role.test.ts`: A (card waits 40 min, the only builder busy, room) -> one rec with the four metrics; B (one reviewer, 2 cards 20 min) -> one rec; no pressure / no room / role at the per-role cap -> none; `hire` with that evidence -> message quotes the numbers |
| 11 removes no one | 4.6, 4.7 | T5 asserts no `fire*` recommendation and no removal action is produced by the new rule |
| 12 reuse first, marked | 4.3, 4.4 | **T6** `apps/server/test/project-staffing.test.ts`: an existing reviewer at 10% busy is reused (allowed list gains the project), a 90% busy one is not, a benched one is not; only missing roles are hired; DTO `staffing` marks reuse and new |
| 13 capacity words, take turns | 4.1 `crewCapacity`, 4.8 | T1 (`crewCapacity` fits / turns / unknown); **T7** web `new-project-plan.test.tsx` (line and turns text) |
| 14 owner edits counts, setup exact | 4.2, 4.4, 4.8 | T6: `staffProjectIn` with edited counts gives reused + hired = count per role; T7 stepper changes survive save; **E2E** (tester) |
| 15 user guide and help | 4.9 | user-guide parser test |
| 16 design approved; defaults | 4.6 "not raised" | this report |

E2E (tester, new spec `e2e/tests/plan-crew-size.spec.ts`): the plan shows each role with count and reason and the
capacity line; lower the builder to 1 and raise the reviewer to 2, Start, and the created team matches, with reused and
new people shown on the setup screen. Existing `e2e/tests/project-plan.spec.ts` changes (recorded for the tester):
the Team section has steppers instead of crew radios (lines ~184-191), and the AI plan test (~644-671) checks the new
capacity and "take turns" words instead of "This crew wants" and the preset radios.

Unit tests the builder updates: `crew-picker.test.tsx` (Team screen unchanged; plan-screen parts move to
`new-project-plan.test.tsx`), `plan.test.ts`, `plan-from-starter` tests, runner `project-plan.test.ts` (mock plans).

## 7. Files

- shared: `crews/sizing.ts` (new), `crews/index.ts` (export, `CrewRole`), `crews/staffing.ts` (`crewCoverageLine` input),
  `projects/plan.ts`, `plan-from-starter.ts`, `bootstrap/spec.ts`, `bootstrap/words.ts`, `api/project-plan.ts`,
  `api/board.ts` (`SAME_REVIEWER_NOTE`), `events/hr.ts`, the project event for `ProjectCrewApproved`, CEO instructions line, tests.
- server: `commands/staffing-plan.ts` (new: `planStaffing`), `commands/crews.ts` (`staffProjectIn`), `commands/agents.ts`
  (`setAgentAllowedProjectsIn`), `bootstrap/engine.ts`, `commands/project-plan.ts` (`toDto`, `sizePlanCrew` calls),
  projection + migration `projects.approved_crew`, `dispatcher/candidates.ts` (`preReviewGuard`), `dispatcher/claim.ts`
  (note), `queries/workability.ts`, `ceo/staffing.ts`, `ceo/actions2.ts`, `ceo/snapshot.ts`, `hr/recommendations.ts`, tests.
- runner: `plan/instructions.ts`, `plan/mock-plans.ts`.
- web: `pages/new-project/PlanView.tsx`, `components/crew/RoleCounts.tsx` (new), `crew/words.ts`, `AiPlanCard.tsx`
  (capacity line variant), tests.
- docs: `docs/USER-GUIDE.md`, `apps/web/src/help/articles/organizations-and-roles.md`.
