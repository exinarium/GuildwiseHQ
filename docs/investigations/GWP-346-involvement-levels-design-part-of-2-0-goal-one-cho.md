# GWP-346: involvement levels ("How involved do you want to be?"): design

Date: 2026-12-20. Design only: no product code, schema or migration changes in this card.

Deliverables (on this branch):
- `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`: the design document
- `docs/design/v2/GW2-07-involvement-boards.html`: the boards

## 1. The question

The goal is one owner choice that sets every place Guildwise waits for a person today. It has three levels (Hands-off, Check-ins, Hands-on), ten per-kind switches, a "Go with your recommendations" switch and a "Decided for you" report section. Some matters are always the owner's. Each switch must be mapped to the mechanism that exists today, with confirmed names.

## 2. Findings: where Guildwise waits for a person today

All names below were confirmed in the code on 2026-12-20.

- **CEO policy** (`packages/shared/src/ceo/policy.ts`):
  - 39 action classes (`ACTION_CLASSES`; GW2-06 lists 37, and `document.file` and `document.approve` were added since).
  - Desk modes keyed `kind:subkind` (`deskMode`).
  - 14 `OWNER_RESERVED_KEYS`, delegated per key (`delegated`, `withDelegation`; `working_branch` is delegated by default).
  - 12 `HARD_NEVER` classes.
  - `evaluatePolicy` with the causes `mode`, `desk`, `reserved`, `untrusted`, `confidence`, `evidence`, `limit` and `never`.
  - Only the owner saves the policy (`updateCeoPolicy` → `requireOwner`). A delegation needs `confirmDelegation`.
- **Stop-loss and the CEO arbitration cap** (`apps/server/src/commands/stop-loss.ts`): `CEO_STOP_LOSS_ARBITRATIONS = 3` (a code constant, not a setting), `ceoArbitrationRefusal`, and `STOP_LOSS_EXTENSION`. The per-project budgets are `stopLoss` (`DEFAULT_STOP_LOSS`).
- **Environment problems**: hard-coded as the owner's. Ada's answer is refused in `apps/server/src/ceo/actions.ts`, and `nextRoute` and the answer guard in `apps/server/src/commands/escalation.ts` send the item to the Desk.
- **Workflow human steps**:
  - `enterHumanStep`, `resolveApprover` and `approveStep` (`apps/server/src/commands/approval.ts`). The approver kinds are `org_owner`, `project_owner`, `starter` and `member`.
  - The design gate is the human step `design_gate` (`DESIGN_GATE_STAGE`, code v7). The project switch is `projects.design_gate`, and the reasons are `high_risk`, `card` and `project`.
  - **Ada has no action that approves an approval step.**
- **Merges**:
  - `mergeGate` and `hasOwnerApprovalStep` (`apps/server/src/commands/finalize.ts`).
  - The project switches `merge_large_without_approval` and `owner_approval_high_risk` (GWP-20), set from `HighRiskApprovalSwitch.tsx` and `OwnerApprovalPanel.tsx`, and `owner-approval-carry.ts`.
  - The builder gate is `agent_action_gates.action_class = 'merge_push'`.
- **DevOps**:
  - Runner local policy `devopsRequests` (`ask`/`auto`, default `ask`; `apps/runner/src/policy/schema.ts`, `grants.ts`, CLI `devops requests`).
  - The local `ceiling` (`docker`, `mountRoots`, `containerEgress`).
  - A24 workstation holds (`workstation_hold`): the server never decides these; only a local yes or a passkey on that computer does.
  - The server side is the CEO class `devops.approve` (recommend) and the reserved key `devops_destructive`.
- **Recipes**:
  - Delivery recipe approval `approveRecipe` (owner only, `apps/server/src/delivery/recipes.ts`, Desk `recipe_approval`).
  - Test-services egress `recipeEgress` / `RecipeApproval` (`apps/runner/src/box/recipe-approval.ts`, which exists; the planning note had it as unconfirmed).
- **Releases**:
  - `releasedBy` per recipe environment (`owner`/`ceo`/`auto`, default `owner`; `packages/shared/src/delivery/recipe.ts`).
  - Production targets are flagged, and the lint `production_no_gate` applies to them.
  - `production_deploy` is reserved but not wired. `release_publish` covers `ship_release` and `release_failed`.
- **First-run A6**:
  - `apps/runner/src/setup/first-choice.ts`: one choice per computer under a root ticket.
  - The presets are `balanced` and `strict` (`SAFETY_PRESETS`, `policyForPreset`), with 12 rows (`safety-rows.ts`). Row 2 is `devopsRequests`.
  - **It is per computer. Involvement is per organization.**
- **Daily report and corrections**:
  - `postCeoReport` already has "Decisions the CEO took in the last 24 hours", with `undoable` and `correctable` per action.
  - `recordCorrection` already does undo, redo and a correction rule (memory). `undoCeoAction` has inverses for priority, model, seniority, allow list, unhire, scale, reopen card, cancel draft and dismiss.
- **Desk levels** (GWP-261, `packages/shared/src/desk/levels.ts`): every Desk sub-kind has a routine or passkey level. This is the full catalogue of owner waits that the design's section 3 (never asked) and section 5 (always yours) draw from.

## 3. Options compared

| Decision | Options | Chosen | Why |
| --- | --- | --- | --- |
| How a level changes behaviour | (a) rewrite the stored `classes`/`desk`/`delegated` on each level change; (b) store the level and switches, and derive the effective policy with a pure overlay at check time | **b** | Hands-on is the identity by construction, so it equals today exactly and a unit test can prove it. The GW2-06 per-action edits are not lost. The always-yours list can be a fixed input the overlay cannot touch |
| Where the level is stored | (a) a new org settings table; (b) inside the CEO policy | **b** | It gets owner-only save, versioning, history and `CeoPolicyChanged` for free. Ada has no action on `ceo.policy` (`HARD_NEVER`) |
| Level change after setup | (a) reset everything; (b) keep everything; (c) re-preset, keep stricter hand-set switches, list looser ones with "Keep" | **c** | Moving towards Hands-on always gives exactly today's behaviour, and the owner's own "Ask me" choices are never lost silently |
| Default for new users | Hands-off / Check-ins / Hands-on | **Check-ins** (release to production, hiring and new roles, design approval ticked) | There is no trust history yet. The kinds with the largest, slowest-to-reverse effects stay with the owner. The daily friction (CI, merges, environments) goes away |
| "Go with your recommendations" scope | (a) lift every recommendation; (b) lift only Ada's own guards | **b** (`mode`, `desk`, `confidence`, `evidence`; never `reserved`, `untrusted`, `limit`, `never`, nor anything irreversible) | Owner "Ask me" choices, injection guards and runaway limits must hold |
| DevOps outside the box | (a) the server level flips the computer's `devopsRequests`; (b) setup on that computer offers it, and the stricter side wins | **b** | The server must never relax a computer's local policy (A6, A24; ledger 2630cac1) |

## 4. Recommendation and design

The design is `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md`:
- Section 1: the words and the default.
- Section 2: the ten switches per level.
- Section 3: never asked, and the list of the prompts it removes.
- Section 4: "Go with your recommendations", "Decided for you" and irreversible decisions.
- Section 5: always yours, and how the design enforces it.
- Section 6: the mapping table (every row confirmed, "exists" or "needs new mechanism").
- Section 7: data model, overlay and level change.
- Section 8: setup and Settings.
- Section 9: the three test-plan scenarios.
- Section 10: risks.
- Section 11: open questions.
- Section 12: the five follow-ups.

The boards are in `GW2-07-involvement-boards.html` (inv-01 to inv-08, computer and phone).

## 5. Acceptance criteria → where they are met

| Criterion | Where |
| --- | --- |
| Design document in docs/design/v2 (GW2-xx), filed with `aom doc file` | `GW2-07-INVOLVEMENT-LEVELS.md` is committed. **Filing:** my shift's `aom` has no `doc` verb ("not available in this version"), so the next stage files it (Card Brief) |
| Boards filed the same way: setup step, Settings > Ada, Decided for you | `GW2-07-involvement-boards.html`: inv-01/01s/02 (setup next to A6), inv-03/p-inv-03/04/05/06 (Settings), inv-07/p-inv-07/08 (report). Same filing note |
| Exact words for the three levels | Design section 1 |
| Default and reason (two or more sentences) | Design 1.1 |
| Per-kind table, all ten kinds, preset per level, can change | Design section 2 |
| Mapping table, value per level, exists or new, confirmed | Design section 6 (every row confirmed) |
| Always-owner list, and that no level reaches it | Design section 5 |
| Never asked at Hands-off and Check-ins, and the prompts removed | Design section 3 |
| "Go with your recommendations", "Decided for you", irreversible handling | Design 4.1 to 4.3; boards inv-07 and inv-08 |
| Behaviour on level change | Design 7.2; board inv-05 |
| Open questions; five follow-ups | Design sections 11 and 12 |
| Architect agent approval, no owner approval | The review stage (an architect agent other than this designer) records it on the card |

## 6. Notes for the next stage

- No product code, test or E2E change belongs to this card.
- The two files must be filed with `aom doc file --file <path> --title "<t>" --tags gw2 --card GWP-346` (GWP-321, merged), once for each file. My `aom` refuses `doc`. If the next stage's `aom` also lacks it, that is an environment question for DevOps or the manager. The files must not be hand-placed in the vault.
- GWP-348 and GWP-349 (question shifts, "Ask the CEO" hooks) and GWP-350 (Ada sees draft cards) are related but share no code with this design. They are named in follow-ups 3 and 4.
