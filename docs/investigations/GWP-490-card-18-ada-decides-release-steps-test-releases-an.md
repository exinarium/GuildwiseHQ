# GWP-490: Ada decides release steps, test releases and new roles when the owner says so

Scope: GuildwiseHQ, target branch `development`. The change is in `apps/server`, with small changes to `packages/shared` (new action names, classes, param schemas and the routing floor). No web or runner source changes.

## 1. The question

1. The switches `recipe_approval`, `release_test` and `hiring` are stored, but they still ask the owner. Ada should decide when the effective switch is `ada` and she is active. Each such decision must be recorded as hers. Production, who may release, gates and secrets stay with the owner at every level.
2. At Hands-on, a card that is both large and high-risk must keep the large-merge approval when only `sensitive_code` is set to Ada. No Ada record is written on that path.
3. "Decided for you" must not list a decision the owner took by accepting one of Ada's recommendations.

## 2. Findings

### 2.1 What happens today with the three kinds

| Kind | Where it is raised | Desk item | Routing today (`involvementRoute`) | What Ada can do with the held item |
| --- | --- | --- | --- | --- |
| recipe_approval | `delivery/recipes.ts` `observeRecipe` → `raiseDeskNotice` (subject `recipe_approval:<projectId>`) | `alert` / `recipe_approval`, not blocking, not pinned | `INVOLVEMENT_SUBKIND_KIND.recipe_approval` → held for Ada at Check-ins and Hands-off | Nothing useful. There is no approve action. `triage dismiss` (non-blocking alert) and `resolve-notice` both **close the notice without approving the recipe** and write a `section3:recipe_approval` "decided" row |
| release_test | `delivery/runs.ts` `requestDeployRunNow`: `releaseDecision` → `waitingFor: 'owner'` → `raiseDeskNotice` (subject `deploy_release:<project>:<env>`, pinned) | `alert` / `deploy_release` | `deploy_release` → `release_test` → held for Ada. **This also happens for production targets**: the notice carries no production flag | Same as above: she can only acknowledge it. Her `deploy` action asks `requestDeployRun` as `ceo`, and `releasedBy: owner` makes the run wait for the owner again |
| hiring (new role) | `commands/designer.ts` `submitDraft` (about line 465) | `approval` / `definition` | `'owner'` (no subkind mapping; GWP-416 table 4.1 left it out because no action existed) | None. `approval` items are refused by triage |

The Card Brief, the planning note and the ledger entry bfda0274 (GWP-416 Q3) all say these three kinds "still ask the owner until a follow-up adds Ada's actions". In practice two of them are worse than that. At Check-ins and Hands-off the recipe and test-release notices are **held away from the owner for 120 minutes**, and Ada can close them unanswered. A held `deploy_release` for a production environment breaks the "release to production is always yours" rule today. This card fixes both.

The planning note points at `commands/devops.ts` `releaseSwitchItem` / `settleSwitchItem` / `handOverSwitchItem`. Those functions are about a computer's DevOps safety-switch items, not release to test. They are **not** part of this change.

### 2.2 How Ada decides other approvals (the pattern to copy)

`ceo/actions10.ts` has `approve-step` and `approve-devops`. The pattern:

- The routing interceptor (`ceo/routing.ts`) holds the Desk item for Ada (`triage.involvement`, `desk_items.held_for`). The item is woken (`ceo/wakes.ts`). It goes back to the owner at the deadline (`INVOLVEMENT_HOLD_MINUTES`) or when the CEO is paused (`releaseInvolvementHoldsWithoutCeo`).
- One CEO action per kind. Its `prepare` re-checks the route with the **stored** policy:
  - `route === 'ada'` → `deskMode: 'decide'`;
  - otherwise `deskMode: 'recommend'` + `ownerKeeps` (so "go with your recommendations" can never lift it).
  - It sets `prepared.involvement = { matter, basis: switchBasis(stored, kind) }`.
- The engine (`ceo/engine.ts` ~679-702) appends `InvolvementDecisionTaken` (section `decided`, actor = the CEO agent) after a decided action when `prepared.involvement` is set. That row is what "Decided for you" reads.
- Ada is active and reachable, or nothing is held and no action runs. `involvementSwitch(db, orgId, kind)` already returns `owner` when the CEO is paused, disabled or missing.

### 2.3 The merge gate trap (part 2)

`commands/finalize.ts` `mergeGate`, lines 97-103:

```ts
if (high && sw.highRisk)
  return (await involvementSwitch(db, card.org_id, 'sensitive_code')) === 'ada' ? 'waived_involvement' : 'approval';
if (large && sw.large)
  return (await involvementLevelOf(db, card.org_id)) === 'hands_on' ? 'approval' : 'waived_involvement';
```

Take a card that is both large and high-risk, with `sensitive_code = ada` hand-set at Hands-on. The first branch returns `waived_involvement` and never reaches the large check, so the large-merge approval is silently dropped. Then `finalizeTail` writes an Ada `InvolvementDecisionTaken` (`involvementMergeDecision`, matter `sensitive_code`) for a merge the owner should have approved.

### 2.4 Owner-accepted recommendations in "Decided for you" (part 3)

- `ceo/accept.ts` runs the recommended action with `origin.acceptedFrom = actionId` and `{ force: true }`. `ceo/corrections.ts` (Correct this → redo) does the same.
- In `runAction` (engine.ts ~681-702), `heldBack` is false under `force` and `lifted` is false. But the third branch, `stored && (prepared.involvement || heldBack)`, is **true** for every action that always sets `prepared.involvement` (`approve-step`, `approve-devops`, held `resolve-notice`, and the three new actions). So when the owner accepts Ada's recommended approve-step, the engine writes a `decided` row in her name. `ceo/decided-for-you.ts` lists it under "Decided for you", in both `postCeoReport` and `renderCeoReportFallback`.
- `memorize` and `reviewEvents` already skip `acceptedFrom`. Only the decision event does not.
- `ceo_actions.accepted_from` is stored (migration 2000, projection `projections/ceo.ts:272`). So the query can also filter out rows already written.

## 3. Options

**A. Deterministic system decision.** When the switch is `ada`, the server approves without asking anyone. This is the GWP-416 option (a), used only for the merge gate after a full review. Rejected for these kinds: a recipe or a role definition needs judgement (lint, what changed), and nothing has reviewed it yet.

**B. Hold for Ada and add one CEO action per kind** (GWP-416 option (b), as `approve-step` / `approve-devops`). Ada judges and the engine records her decision. Holds expire to the owner, and a paused CEO hands everything back. **Chosen.** It is "the same way other Ada-decided approvals already work" (card requirement 1), and it reuses the hold, wake, fallback and decision record without new machinery.

**Floor placement.** A check only in the action can be bypassed by the hold: a held notice that Ada never answers still waits 120 minutes, and other actions (triage, resolve-notice) could close it. So the floor is enforced in **three server layers**:

1. **Raise time**: the item's `data.ownerOnly` flag, computed on the server.
2. **Routing**: `involvementRoute` never holds an item unless `ownerOnly === false`.
3. **The action and the lowest server function**: the recipe approve core and `releaseDecision` re-check against current data.

## 4. Design

### 4.1 Shared (`packages/shared`)

**`src/ceo/ipc.ts`:**
- Add the action names `'approve-recipe'`, `'release-test'` and `'approve-definition'`, with doc comments in the style of lines 67-70.
- Add param schemas next to `ApproveDevopsParamsSchema`:

```ts
export const ApproveRecipeParamsSchema = z.object({
  project: z.string().min(2).max(10),            // project key
  hash: z.string().regex(/^[0-9a-f]{64}$/),      // the observed hash Ada judged
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().min(1).max(1000),
}).strict();
export const ReleaseTestParamsSchema = z.object({
  item: z.uuid(),                                // the deploy_release Desk item
  note: z.string().trim().min(1).max(1000),
}).strict();
export const ApproveDefinitionParamsSchema = z.object({
  item: z.uuid(),                                // the approval:definition Desk item
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().min(1).max(1000),
}).strict();
```

**`src/ceo/policy.ts`:**
- Add three classes to `ACTION_CLASSES`, `CLASS_LABEL` and `DEFAULT_CEO_POLICY.classes`, all `recommend` so Hands-on is unchanged:
  - `delivery.approve_recipe`: "Approve or reject a delivery recipe change"
  - `deploy.release_test`: "Release a waiting deploy to a test environment"
  - `definition.approve`: "Approve or reject a new role"
- Do **not** add them to the hard-never list.

**`src/ceo/involvement.ts`:**
- `INVOLVEMENT_CLASS_KIND` gains `'delivery.approve_recipe': 'recipe_approval'`, `'deploy.release_test': 'release_test'` and `'definition.approve': 'hiring'`. The overlay sets them to `decide` only when the switch is `ada`, and `askMeKindOf` picks them up.
- `INVOLVEMENT_SUBKIND_KIND` gains `definition: 'hiring'`.
- `involvementRoute`: **before** the `subKind` lookup, add the floor for the three subkinds:

```ts
/** Sub-kinds that Ada may decide only when the server marked the item as not owner-only (GW2-07 section 5 floor). */
const FLOOR_SUBKINDS: readonly string[] = ['recipe_approval', 'deploy_release', 'definition'];
...
if (FLOOR_SUBKINDS.includes(sub)) {
  if (notTheOwners) return 'owner';
  const d = (facts.data ?? null) as { ownerOnly?: unknown } | null;
  if (d?.ownerOnly !== false) return 'owner';   // missing flag = owner (conservative)
  return by(INVOLVEMENT_SUBKIND_KIND[sub] as InvolvementKind);
}
```

  `definition` is a grant-level Desk level, not one of the never-Ada levels. Its reserved key `definition_approval` is not in `ALWAYS_YOURS_RESERVED`, so the earlier checks let it through, as wanted.

**`src/prompt/ceo.ts`:** add three verb lines after `approve-devops` (line 21), saying when each applies and that production, who releases, gates, secrets, workflows and wide roles stay the owner's.

**`src/ceo/involvement-words.ts`:** no change. "Hiring and new roles" already describes switch 6.

### 4.2 The floor classifiers (server, pure where possible)

**New file `apps/server/src/delivery/recipe-floor.ts`:**

```ts
export type RecipeFloorReason = 'first_approval' | 'production' | 'released_by' | 'gate' | 'secrets' | 'outside_sandbox' | 'shared_file';
/** Why approving the observed recipe stays the owner's (empty: Ada may decide it). Pure: the caller passes the production target names. */
export function recipeOwnerOnly(row: { approved_hash, approved_parsed, parsed, approved_files, files }, productionTargets: Set<string>): RecipeFloorReason[]
```

The function compares `approved_parsed` with `parsed`, environment by environment (reuse the field list of `recipeDiff`). It returns the reasons that apply, from the list below.

- **`first_approval`**: there is no `approved_hash`. The first approval switches the project to recipe delivery (`DeliveryModeSet`) and so decides who and what may release at all.
- **`production`**: an environment that is added, removed or changed in any way (including its `scripts/<env>.sh` file) has a target in `productionTargets`. This uses lower-case names, as `envProductionCheck` does, and an unknown target name counts as production. Environments in the `live` role (`environmentRoles`) count as production too.
- **`released_by`**: `releasedBy` changed, or a new environment has `releasedBy !== 'owner'`.
- **`gate`**: `gate` changed, or a new environment has `gate !== 'none'`.
- **`secrets`**: `secrets` or `envFile` changed, or a new environment has either.
- **`outside_sandbox`**: `docker` turned on. This one is not in the card's list. It is added to be conservative, because it crosses the same security boundary as secrets. The floor only ever adds owner asks.
- **`shared_file`**: a changed, added or removed file that is not `scripts/<env>.sh` of a non-production environment, and not `setup.json` or `recipe.yaml` (those two are covered by the per-environment diff). A shared helper script can change what production runs.

The caller loads `productionTargets` from `deploy_targets WHERE project_id=$1 AND removed_at IS NULL AND production` (the same query as `serverLint`).

**New-role floor, in `commands/designer.ts`, next to `requireOwnerForWideRole`:**

```ts
/** Why a definition stays the owner's to approve (empty: Ada may decide it under the hiring switch). */
export function definitionOwnerOnly(kind: DefinitionKind, def: RoleDefinition | WorkflowDefinition): string[]
```

- A **workflow** is always owner-only (`'workflow'`). A workflow defines approval steps, human stages and who claims which stage, so it changes gates. The card asks for new-role approvals only.
- A **role** is owner-only when:
  - `permissions.readOrgRepos` is set (`'wide_access'`; the server already keeps it for the Owner); or
  - any `COMMON_DENIED_SHELL` pattern is missing from `deniedShellPatterns` (`'shell_denials'`). A role that may `git push` can go around the merge gate, so it changes gates.

**Release-to-test floor:** a waiting run is owner-only when its target is production or its environment is `live`.

### 4.3 Raise time: mark the items

- **`delivery/recipes.ts` `observeRecipe`**:
  - When raising the `recipe_approval` notice, add `ownerOnly: reasons.length > 0` and `floor: reasons` to `data`.
  - If an open `recipe_approval` notice for the project is **held for Ada** (`held_for IS NOT NULL AND triage='pending'`) and the observed hash changed, close it (`closeDeskNotice`, note "the recipe changed again") and raise a fresh one. Otherwise `raiseDeskNotice` keeps the stale `ownerOnly` because it dedupes by subject.
  - The owner's path is unchanged: an open notice on the owner's Desk is left as it is.
- **`delivery/runs.ts`** (block at ~1207): add `ownerOnly` and `production` to the `deploy_release` notice `data`. They are true if any waiting target is production or the environment is `live`. Keep `production` per outcome while looping over the targets (the `production` variable already exists there).
- **`commands/designer.ts` `submitDraft`**: add `data: { ownerOnly, floor, definitionKind: kind }` to the `DeskItemCreated` payload. Check that `DeskItemCreated.payload.data` is accepted for `approval` items; it is optional on the schema.

Routing then holds an item for Ada only when `ownerOnly === false` and the switch resolves to `ada`. Every other item goes to the owner's Desk exactly as today. Items without the flag go to the owner, which also covers items raised before the deploy.

### 4.4 Ada's three actions (new file `apps/server/src/ceo/actions12.ts`, registered in `ceo/registry.ts`)

Use the `actions10.ts` structure, with `auditRefusals: true`. All three share:

```ts
const stored = env.ceo.storedPolicy ?? env.ceo.policy;
const route = involvementRoute(stored, item.kind, item.subkind, { data: freshData, addresseeIsOwner: true });
return { ...base,
  deskMode: route === 'ada' ? 'decide' : 'recommend',
  ...(route === 'ada' ? {} : { ownerKeeps: kind }),
  reservedKey: route === 'ada' ? null : <reserved key below>,
  data: {...},
  involvement: { matter: kind, basis: switchBasis(stored, kind) },
};
```

Always pass **freshly recomputed** `ownerOnly` data, not the stored item data, so the action is the authoritative check. None of the three returns an inverse: approvals cannot be undone, which makes them `reversible: false`, and "go with your recommendations" never lifts them.

**`approve-recipe`** (class `delivery.approve_recipe`, subject `project`):
- `prepare`:
  - Find the project by key in `env.orgId`, then the recipe row and the open `recipe_approval` item.
  - Refuse when there is no recipe, `observed_hash !== p.hash`, the lint has errors, or (for approve) `guidedEnvsWithoutDryRun` is not empty. Use the same texts as `approveRecipe`.
  - Compute `recipeOwnerOnly`. Floor non-empty → `route = 'owner'`, `ownerKeeps: 'recipe_approval'`, and `reservedKey: 'production_deploy'` when `production` is in the reasons. That key is in `ALWAYS_YOURS_RESERVED`, so `evaluatePolicy` can never allow it.
  - Put the reasons in the recommendation text.
- `execute`: split `approveRecipe` / `rejectRecipe` into an owner path (unchanged: `loadVisibleProject`, `ownerOrThrow`) and a core:

```ts
export async function approveRecipeCore(ctx, tx, row, project, hash, by: { userId: string; ceoAgentId?: string })
```

  - The core is everything inside the transaction from the `FOR UPDATE` on.
  - When `ceoAgentId` is set, the core **re-runs `recipeOwnerOnly` inside the transaction** and throws `forbidden('owner_only_recipe', ...)` if it is not empty. This is the server floor, independent of the action.
  - Events keep `by: env.owner.id`. Add an optional `byAgentId` to `DeliveryRecipeApproved` / `DeliveryRecipeRejected` (shared `events`). The audit then shows Ada, as `ApprovalDecided.byAgentId` does.
  - Close the notice with `closeDeskNotice(ctx, 'recipe_approval:<id>', env.owner.id, note)`.

**`release-test`** (class `deploy.release_test`, subject `desk`):
- `prepare`:
  - Load the item (`alert` / `deploy_release`, open, in this org) and its `data.runIds`.
  - Load the waiting runs with `listDeployRuns(..., { ids, status: ['waiting_release'] })`, which already joins `target_production`.
  - Any production or `live` run → `route = 'owner'`, `reservedKey: 'production_deploy'`, `ownerKeeps: 'release_production'`.
  - No waiting run left → refuse "nothing waits to be released".
- `execute`: release each run through `requestDeployRun` with

```ts
requester: { kind: 'ceo', id: env.agentId, name: env.agentName, provenance: 'wake', involvement: 'release_test' }
```

  - Add `involvement?: 'release_test'` to `DeployRequester` (`delivery/runs.ts:78`).
  - In `releaseDecision`, add one branch **before** the final `waitingFor: 'owner'`:

```ts
// The owner handed test releases to Ada (switch "Release to test"): never production, never on an untrusted wake.
if (env.releasedBy === 'owner' && requester.kind === 'ceo' && requester.involvement === 'release_test' && !production && !requester.untrusted)
  return { release: true, by };
```

  - In `requestDeployRunNow`, before `releaseDecision`, strip the flag unless `await involvementSwitch(ctx.pool, project.org_id, 'release_test') === 'ada'`. That is defence in depth against a paused CEO or a switch changed between `prepare` and `execute`.
  - `production` must include the `live` role there. If the variable does not already, the builder adds it next to the target's `production`.
  - Close the notice as `releaseFromQueue` does (lines 1441-1452), with `env.owner.id`.

**`approve-definition`** (class `definition.approve`, subject `desk`):
- `prepare`:
  - Load the item (`approval` / `definition`, open, in this org) and the pending role or workflow (`role_definitions` / `workflow_versions` by `desk_item_id`).
  - Compute `definitionOwnerOnly`. Floor non-empty → `route = 'owner'`, `reservedKey: 'definition_approval'`, `ownerKeeps: 'hiring'`.
- `execute`:
  - Resolve the Desk item and the definition in one transaction. Use the same function the owner's Desk resolve uses: `commands/desk.ts` routes `approval:definition` to `resolveDefinitionIn(ctx, tx, user, item, resolution, note)`. Call that with `env.owner` (an org manager), followed by the `DeskItemResolved` event with `by: ceoBy(env)`, the way `approve-devops` uses `resolveDevOpsApproval`.
  - Re-run `definitionOwnerOnly` inside the transaction and throw when it is not empty. This is the server floor.
  - With `reservedKey: null` on the Ada path, `reviewEvents` raises no extra `ceo_decision` Desk item. Her decision shows only under "Decided for you", as `approve-devops` does.

**Triage guards (`ceo/actions.ts`):**
- `heldTriageRefusal` refuses `recipe_approval` and `deploy_release` alerts: "decide it with approve-recipe" or "release it with release-test, or leave it for the owner".
- `resolveNotice.prepare` refuses the same two subkinds.
- This closes the hole described in 2.1, where Ada could acknowledge or dismiss the notice without the recipe being approved or the run released.

**Wakes:** `DeskItemCreated` already wakes Ada for these subkinds (they are not in `NO_WAKE_SUBKINDS`). The builder should check that the wake text names the right verb. Add a hint where `wakes.ts` / `brief.ts` hints `approve-devops`.

### 4.5 Merge gate (part 2), `commands/finalize.ts` `mergeGate`

Replace lines 97-103 with:

```ts
// Each approval the project asks for must be handed over by its own rule: sensitive code by the sensitive_code switch,
// a large merge by the level (GW2-07 section 3). A card both large and high-risk needs both; at Hands-on the large-merge
// approval stays the owner's whatever sensitive_code says.
const needHigh = high && sw.highRisk;
const needLarge = large && sw.large;
if (needHigh && (await involvementSwitch(db, card.org_id, 'sensitive_code')) !== 'ada') return 'approval';
if (needLarge && (await involvementLevelOf(db, card.org_id)) === 'hands_on') return 'approval';
if (needHigh || needLarge) return 'waived_involvement';
return high ? 'waived_high_risk' : 'waived';
```

Every other case returns what it returns today:

| Case | Today | After |
| --- | --- | --- |
| High only (`sw.highRisk`) | Switch decides | Same |
| Large only (`sw.large`) | Level decides | Same |
| Both, project waives large (`!sw.large`) | Switch decides | Same |
| Both, project waives high (`!sw.highRisk`) | Level decides | Same |
| Both, both switches on, Check-ins/Hands-off with `sensitive_code = ada` | `waived_involvement` | Same |
| Both, both switches on, Hands-on with `sensitive_code = ada` | `waived_involvement` (bug) | `approval` |
| Both, both switches on, `sensitive_code = owner` | `approval` | Same |

- **No Ada record on the forced path.** `involvementMergeDecision` is appended only when `waiver === 'involvement'` (`finalizeTail` line 579), so an `approval` result writes none. That needs no extra change, but a test must assert it.
- `involvementMergeDecision` keeps its matter. When both conditions were waived, `high` is true, so the matter is `sensitive_code`.
- `queries/testing.ts:36` reads `mergeGate` for the Finalize panel and follows automatically.

### 4.6 "Decided for you" (part 3)

1. **Engine (`ceo/engine.ts` ~692-702)**: the owner's own decision writes no Ada record.

```ts
// The owner accepted (or corrected and redid) this call: it is the owner's decision, not one taken for him.
const ownerTook = opts.force === true || !!origin.acceptedFrom;
const decisionEvents = ownerTook ? [] : lifted ? [...] : stored && (prepared.involvement || heldBack) ? [...] : [];
```

2. **Query (`ceo/decided-for-you.ts`)**: add `AND a.accepted_from IS NULL` to the `decidedRows` WHERE clause. The join is a LEFT JOIN, and rows without an action (merge gate, architect approval, routing) have `a.accepted_from` NULL, so they stay. Rows written before this fix are never listed. They are never marked `reported_in` either, which does no harm. `postCeoReport` and `renderCeoReportFallback` both call `decidedForYou`, so both are covered.

3. The decisions Ada takes under 4.4 go through the normal engine path (not `force`, no `acceptedFrom`) and appear as before.

## 5. Files to change

| Area | Files |
| --- | --- |
| Shared | `src/ceo/ipc.ts` (3 names, 3 param schemas); `src/ceo/policy.ts` (3 classes, labels, defaults); `src/ceo/involvement.ts` (class map, `definition` subkind, `FLOOR_SUBKINDS` in `involvementRoute`); `src/prompt/ceo.ts` (verbs); `src/events/*` (`byAgentId` on `DeliveryRecipeApproved` / `Rejected`) |
| Server, delivery | `delivery/recipe-floor.ts` (new); `delivery/recipes.ts` (`ownerOnly` data, re-raise of a held stale notice, `approveRecipeCore` / `rejectRecipeCore` split); `delivery/runs.ts` (`DeployRequester.involvement`, `releaseDecision` branch, switch re-check, `ownerOnly` / `production` on the notice) |
| Server, definitions | `commands/designer.ts` (`definitionOwnerOnly`, `ownerOnly` data on submit, floor re-check for the CEO path) |
| Server, CEO | `ceo/actions12.ts` (new: approve-recipe, release-test, approve-definition); `ceo/registry.ts`; `ceo/actions.ts` (triage and resolve-notice refusals); `ceo/engine.ts` (`ownerTook`); `ceo/decided-for-you.ts` (`accepted_from` filter); wake / brief hint for the three verbs |
| Server, finalize | `commands/finalize.ts` (`mergeGate`) |
| Not changed | Runner (`apps/runner/src/box/recipe-approval.ts`), web (Settings > Ada), `commands/devops.ts` switch items, `INVOLVEMENT_PRESETS`, migrations (no new column: `held_for`, `involvement_decisions` and `accepted_from` exist) |

## 6. Tests and acceptance criteria

The test files are in `apps/server/test` unless named otherwise. Use `helpers/ceo.ts` (`appoint`, `wakeNow`, `startCeoShift`, `act`), `helpers/delivery.ts` (`deliveryWorld`, `observe`) and the `set(involvementPreset(...))` helper of `involvement-approvals.test.ts`. "Unset" means the level preset without `handSet`; "switch" means `kinds[k]` with `handSet: [k]`.

| # | Acceptance criterion | Test |
| --- | --- | --- |
| 1 | Switch at Ada (Ada active): Ada decides, no owner approval item, Ada record | **New `involvement-release-approvals.test.ts`**, one `describe` per kind. A non-production recipe change, a waiting run on a non-production target, and a role draft with default denials and no `readOrgRepos` are each **held** (`held_for` set, not on the owner's Desk query). Ada's action approves: the recipe row is `approved` with `byAgentId`, the run is `queued` with `DeployGateSatisfied.releasedBy.kind = 'ceo'`, the role is `approved`. One `involvement_decisions` row has `section='decided'`, `matter=<kind>` and `basis='switch'`, and its event actor is the CEO agent. Also cover reject for recipe and definition |
| 2 | Switch at owner: as before, no Ada record | Same file. With the kind at `owner` (hand-set at Hands-off), the item is on the owner's Desk (`held_for` NULL), Ada's action is `recommended` with `ownerKeeps`, and there is no `involvement_decisions` row for the kind. The owner's button approves as today (existing `recipe-approval.test.ts` and `delivery-recipe-review.test.ts` stay green) |
| 3 | Per level, unset switch follows the level | **Shared** `packages/shared/test/ceo-involvement.test.ts`: a table over 3 levels × 3 subkinds × {unset, `ada`, `owner`} × {`ownerOnly: false`, `true`, missing} asserts `involvementRoute`. Expected for unset: Hands-off → ada, ada, ada; Check-ins → ada, ada, **owner** (hiring); Hands-on → owner. Update the existing case at lines 193-205 to pass `{ data: { ownerOnly: false } }`. **Server**: one `it` per level for each kind, which runs the hold and action and checks the outcome (6 server cases plus the shared table) |
| 4 | Ada not active: owner | Same server file. With the CEO paused (`helpers/ceo.ts`, as in `involvement-approvals.test.ts` "stays with the owner while the CEO is paused"), each kind at Hands-off reaches the owner's Desk and the action does not run. Also a direct `releaseDecision` unit case: the `involvement` flag is stripped when `involvementSwitch` is `owner` |
| 5 | A production recipe change asks the owner at every level, with no Ada record | Unit `recipe-floor.test.ts` for `recipeOwnerOnly` (each reason, `shared_file`, an unknown target, a `live` environment, a first approval). Server: for each level with `recipe_approval = ada` hand-set, a change to a production environment goes to the owner's Desk, `approve-recipe` is `recommended`, and `approveRecipeCore` called as the CEO throws `owner_only_recipe`. No `involvement_decisions` row |
| 6 | Who may release, gates, secrets → owner everywhere | `recipe-floor.test.ts`: `releasedBy`, `gate`, `secrets`, `envFile` and `docker` changes. `definitionOwnerOnly` unit: a workflow, `readOrgRepos`, a missing `git push*`. Server: at Hands-off with all three switches at `ada`, each case reaches the owner, Ada's action recommends, and there is no record. A production `deploy_release` is never held, and `release-test` recommends with reserved `production_deploy` |
| 7 | Hands-on, large + high-risk, only `sensitive_code = ada` | Extend `involvement-approvals.test.ts` "the merge gate by level and switch" (line 377): `mergeGate` is `approval`, and `finalizeTail` returns `awaiting_approval` with no `InvolvementDecisionTaken` for the card |
| 8 | Large only, high only: as before | Same `describe`: large-only and high-only at each level, both with `sensitive_code` at `ada` and at `owner`, give the values in the table in 4.5. The existing `owner-approval-switches*.test.ts` stay green |
| 9 | Accepted recommendation not in "Decided for you" | Extend `involvement-go-with.test.ts` (or `ceo-report-front-door.test.ts`). With the switch at `owner`, Ada recommends `approve-step`, and the owner accepts through `accept.ts`. No `involvement_decisions` row is written. Also seed one legacy row tied to an accepted action (`ceo_actions.accepted_from` set), then assert `decidedForYou` omits it and both `renderCeoReportFallback` and the posted report text leave it out |
| 10 | Ada's own decisions still listed, including the new kinds | Same test: the Ada-decided rows from #1 appear in `decidedForYou().decided` and in both renderings |
| 11 | Existing suites pass | Run `involvement-approvals`, `involvement-go-with`, `involvement-routing`, `involvement-stop-loss`, `owner-approval-switches`, `owner-approval-switches-lean`, `recipe-approval`, `delivery-recipe-review`, `design-gate-owner-approval`, `ceo-report-front-door` and `ceo-decided-mail`, plus `packages/shared` `ceo-involvement` and `ceo-go-with` |

Also add triage-guard tests: `triage dismiss` and `resolve-notice` on a held `recipe_approval` or `deploy_release` are refused. Add them to the "a held item that waits for an answer is not closed by triage" `describe`.

No E2E spec needs a change: no UI or selector changes.

## 7. Risks

- **The policy screen shows three new classes.** The web reads `ACTION_CLASSES` and `CLASS_LABEL` generically, so no web change is needed. Hands-on stays identical because the defaults are `recommend`. The identity test (`applyInvolvement(DEFAULT_CEO_POLICY)`) must stay green.
- **Stale `ownerOnly` on a held notice.** Handled by re-raising (4.3), by the action computing fresh data, and by the core re-check. The worst case is that Ada recommends and the owner gets it at the hold deadline. It is never a looser outcome.
- **A deploy notice for an environment with mixed targets.** It is owner-only as a whole, and Ada never releases a part of it. This is the conservative choice.
- **The `ownerTook` change also affects the redo path of corrections.** That is intended: Correct this → redo is the owner's decision. Check `ceo-decided-mail.test.ts` and the corrections tests.
- **Overlapping cards.** GWP-527 ("Correct this") reads `involvement_decisions`, and GWP-526 / GWP-525 touch the involvement settings UI. No shared code is changed here except the decision-row filter. Merge `development` before building.
- **Size.** About 600-900 changed lines across shared, delivery, designer, CEO and finalize. The card is already rated large.

## 8. Recommendation

Build option B with the three-layer floor:
- three new CEO actions (`approve-recipe`, `release-test`, `approve-definition`);
- `ownerOnly` flags at raise time;
- the floor in routing, plus re-checks in `approveRecipeCore`, `releaseDecision` and `resolveDefinitionIn`;
- the two-rule `mergeGate`;
- the `ownerTook` guard in the engine, plus the `accepted_from` filter in `decidedForYou`.
