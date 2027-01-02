---
title: "GW2-07-INVOLVEMENT-LEVELS"
kind: file
status: draft
version: 1
tags: ["gw2"]
---
# How involved do you want to be? Involvement levels for the owner

Date: 2026-12-20. Status: **design only.** Checked by an architect, not sent to the owner for approval. Boards: `GW2-07-involvement-boards.html` (open it in a browser). This extends GW2-06 (Settings > Ada) and the A6 safety step in first-run setup (GW2-02 fr-06). It does not redesign them.

**What this is.** Today Guildwise waits for a person in many places: Desk approvals, questions only the owner may answer, workflow approval steps, DevOps holds on a computer, recipe and release approvals. Each one has its own switch, and some have none. This design adds one choice, **"How involved do you want to be?"**, that sets all of them at once, plus one switch per kind of decision for owners who want to fine-tune.

The owner says what to build, says when to release to production and decides who may act. With the default level everything else runs without him. If he wants to stay in the loop for some kinds of decision, he can.

**How to read it.** Section 6 maps every switch to the code that exists today. A name marked **confirmed** was checked against the code on 2026-12-20. Anything new is marked **(new)**. The "internal" columns are for builders. No internal name appears on a screen.

## 1. The three levels: words for setup and Settings

Use these words as written, in both setup and Settings.

| Level | Title | One line (setup and Settings) | Longer help (Settings, "What this means") |
| --- | --- | --- | --- |
| Hands-off | **Hands-off** | "Ada and the team decide everything except what only you can do. You get a daily report and can undo." | "You say what to build and when it goes live. Ada answers the team's questions, approves designs, finishes and merges work, fixes broken tests and handles your computers' requests. Each morning her report lists what she decided for you, and you can correct anything." |
| Check-ins | **Check-ins** | "Like hands-off, but Ada asks you first about the kinds of decision you pick." | "Pick what still comes to you, for example production releases, new roles or the design of large and risky cards. Everything else runs like hands-off and shows in Ada's daily report." |
| Hands-on | **Hands-on** | "Guildwise asks you as it does today. Ada handles only what you have already let her handle." | "Nothing changes from how Guildwise works now. Use the switches below or Settings > Ada to hand single things over." |

Question title: **"How involved do you want to be?"**. Sub-line: "You can change this at any time in Settings > Ada."

Three things are true at every level. They are shown under the choice as "Always yours":
- "Secrets, sign-ins and provider keys"
- "Billing and budgets"
- "Who is in your organization and what they may do"
- "This choice itself"
- "Deleting projects or data"
- "Releases to your live site, unless you hand them to Ada"

### 1.1 Default for new users: Check-ins

A new owner sees **Check-ins** selected, with three kinds already ticked: **Release to production**, **Hiring and new roles**, and **Design approval** (only cards the design gate stops: large or risky).

Why Check-ins and not Hands-off: a new owner has no history with Ada yet. There are no past decisions for her to point to and no correction rules, and the owner has never seen a "Decided for you" report. Starting at Hands-off would ask him to trust decisions he has never watched. Check-ins keeps the three kinds of decision with the largest, slowest-to-reverse effects (what goes live, how the team is made up, how risky changes are designed). Everything that today interrupts an owner several times a day is handed over: CI, flaky tests, merges, environment problems, budget extensions. That matches the product promise on the welcome screen: "They come to you only when a decision is yours".

Why not Hands-on: Hands-on is today's behaviour, and today a new owner is asked about red CI, rebases and test environments he cannot judge. That is the friction this design removes.

**Moving up later (new).** After 14 days with no "Correct this" on the three kinds, Ada adds one line to her daily report: "You have not corrected any of my decisions in 14 days. Want to go hands-off?". It has a link to Settings > Ada. She never changes the level herself (section 5).

**Existing organizations** are set to **Hands-on** when this ships, so nothing they see changes (section 7.3).

## 2. The ten kinds of decision: switches per level

Each switch has two values: **"Ada decides"** and **"Ask me"**. A level is a preset of the ten switches. Hands-on's preset is exactly today's behaviour.

| # | Switch (screen label) | One line under it | Hands-off | Check-ins (new user default) | Hands-on (today) | Owner can change it? |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Design approval | "Designs the design gate stops: large cards and cards that touch sign-in, permissions, secrets, data or billing." | Ada decides (an architect checks the design first, see follow-up 2) | **Ask me** (ticked) | Ask me | Yes, at every level |
| 2 | Finish without a requirement | "A card is done except for a requirement that cannot be met. Finish it anyway, or keep it open." | Ada decides | Ada decides | Ask me | Yes |
| 3 | More attempts for a stuck card | "A card used its build and review budget and Ada already gave it 3 extensions." | Ada decides, up to 3 more extensions (6 in all), then she cancels or splits the card and tells you | Ada decides (same) | Ask me (after Ada's 3) | Yes |
| 4 | Environment problems | "A broken test database, a full disk, a missing tool: mark it fixed or send DevOps." | Ada decides | Ada decides | Ask me | Yes |
| 5 | Cancel a card | "Stop a card that is no longer needed. Cancelling more than 3 at once stays yours." | Ada decides | Ada decides | Ask me | Yes |
| 6 | Hiring and new roles | "New roles and ways of working, and letting a team member go. Ada already hires within her limits at every level." | Ada decides | **Ask me** (ticked) | Ask me | Yes |
| 7 | DevOps work outside the private space | "What DevOps asks to do on your computers outside the agents' private space. Each computer's safety settings still apply." | Ada decides (within each computer's safety settings) | Ada decides (same) | Ask me | Yes. Work that deletes or changes live systems stays yours unless you hand it over (section 4) |
| 8 | Release steps (recipes) | "New or changed release steps and test containers that need the internet." | Ada decides, except changes that touch a production environment (those follow switch 10) | Ada decides (same) | Ask me | Yes |
| 9 | Release to test | "Put a finished version on a test or staging site." | Ada decides | Ada decides | Ask me | Yes |
| 10 | Release to production | "Put a version on your live site, or publish a release (version, change list, tag)." | **Ask me** | **Ask me** (ticked) | Ask me | Only by handing it to Ada on purpose (passkey). No level sets it to Ada |

**Proposal, open question 3:** an eleventh switch, **"Changes to sensitive code"**: "Merging a card that touches sign-in, permissions, secrets, data or billing (owner approval for high-risk cards)." Hands-off: Ada decides. Check-ins: Ask me (ticked). Hands-on: Ask me (the project switch, on by default since GWP-20). Without it, high-risk merges fall into section 3 (merges are never asked at Hands-off or Check-ins). That would quietly undo the GWP-20 default for every Check-ins owner.

**What "Ada decides" means everywhere.** Ada (the CEO agent) decides inside today's guards. She still recommends instead of deciding when she is not sure enough, when outside text started it, when she has no rule or past decision to cite, or when a limit is reached (GW2-06, 2). Every decision goes on her daily report (section 4.2).

**What "Ask me" means.** The item lands on the owner's Desk as today, with Ada's recommendation when she has one.

**If Ada is paused or cannot run.** Every item waits on the owner's Desk, as today's stop-loss hold already does when Ada is unreachable (`stopLossRoute`). A level never leaves an item with nobody to answer it.

## 3. Never asked at Hands-off and Check-ins: CI, tests, pins, rebases, merges

At **Hands-off** and **Check-ins**, CI, flaky tests, pin bumps, rebases and merges into the project's working branch are handled by the team and Ada. They are **reported, not asked**. They appear in the daily report under "Handled by the team" (section 4.2), never as a Desk question. At **Hands-on** they stay as today.

Today's prompts this removes from the owner's Desk at Hands-off and Check-ins (Desk sub-kinds, confirmed in `packages/shared/src/desk/levels.ts` and `packages/shared/src/testing/index.ts`):

| Today's Desk prompt (internal sub-kind) | Who handles it instead |
| --- | --- |
| CI blocked, "Run CI now" (`ci_blocked`) | Ada re-runs or sends the card back to its builder |
| Flaky suite (`flaky_suite`) | Ada files a fix card for the tester |
| Regression loop (`regression_loop`) | Ada (as `alert:*` today) |
| Handoff check produced no verdict (`handoff_check_broken`) | Ada asks DevOps (inside the computer's safety settings) |
| Test environment failed (`test_environment`), run stop timed out (`run_stop_timeout`) | Ada retries or asks DevOps |
| Submodule pin bump (`submodule_pin`) | Ada approves the pin bump in the working branch |
| Rebase or merge conflict DevOps could not solve (`conflict_unresolved`), work set aside (`conflict_set_aside`) | Ada sends it back to the card's builder |
| Main branch merge skipped (`main_merge_skipped`) | Ada |
| Which branch a repository works on (`working_branch`) | Ada (already handed to Ada by default today) |
| Large merge (`large_merge`), finalize failed (`finalize_failed`) | Ada (owner-reserved `finalize_merge`, handed to Ada by the level) |
| Pull request review timed out twice (`pr_review_timed_out_twice`) | Ada |
| Notices that only inform: conflict attempt, branch cleanup, PR notice, regression target mismatch (`conflict_attempt`, `branch_cleanup`, `pr_notice`, `regression_target_mismatch`) | Not on the Desk at all; one line in the report |

These stay prompts at every level because they are on the always-yours list or need a local yes: not pushed (`not_pushed`) and saved work (`saved_work`), which may hold the owner's own unpushed work, and the "deletion" items (`leftover_containers`, `devops_card_worktree`). Repository has no first commit (`repo_empty`) and no main branch set (`main_branch_unset`) are also kept, because they create things on the owner's code account (open question 6).

"Merges into the working branch" means the card's completion action landing in the project's working branch. A release to production is not a merge; switch 10 governs it.

## 4. "Go with your recommendations" and the "Decided for you" report

### 4.1 The switch

Screen words: **"Go with your recommendations"**. Under it: "When Ada would only suggest something, she does it instead of waiting for you. Everything she does this way is in her daily report, where you can correct it."

- Available at every level. Preset: **off** at Hands-on and Check-ins. **On** at Hands-off. The owner can change it at every level.
- **What it lifts.** Recommendations that come from Ada's own settings: an action set to Recommend on the "What Ada may do" list, a Desk line set to Recommend, how sure she must be, or a missing rule to cite. In the policy check these are the causes `mode`, `desk`, `confidence` and `evidence` (`evaluatePolicy` in `packages/shared/src/ceo/policy.ts`, confirmed).
- **What it never lifts.**
  - A switch the owner set to "Ask me" (cause `reserved`, when the matter is not handed over).
  - Anything on the always-yours list (cause `never`, `HARD_NEVER`).
  - Work started by outside text (cause `untrusted`).
  - A limit that has been reached (cause `limit`). Limits exist to stop a runaway, so a limit still asks.
  - **Any decision Guildwise cannot undo** (4.3). An irreversible recommendation still waits on the Desk.
- **When.** She acts at once. The Desk item is not shown. Its record goes to "Decided for you" with the reason "You asked me to go with my recommendations".

### 4.2 Ada's daily report: "Decided for you"

Ada's daily report (`postCeoReport` in `apps/server/src/ceo/report.ts`, confirmed) already has a section "Decisions the CEO took in the last 24 hours". Each line in that section already carries `undoable` and `correctable`. The section is renamed and extended:

**Heading:** "Decided for you". Sub: "What Ada decided in the last 24 hours that would have come to you. Correct anything you would have done differently."

**Each entry** (board `inv-07`):
- **What:** one line, plain words. Example: "Finished PAW-42 'Booking reminders' without the SMS requirement."
- **Why:** Ada's reason, one or two sentences, from the action's stored reason. Example: "The SMS provider is not set up, and you said on 12 Dec that e-mail reminders are enough for now."
- **How she could decide:** one chip: "Your level: hands-off", "Your switch: Ada decides", "Go with your recommendations", or "Handed to Ada on 18 Dec".
- **Correct this** (button). It opens a sheet with three choices:
  1. "Undo it": shown only when the action can be undone. It runs today's undo (`undoCeoAction`, confirmed).
  2. "Do this instead: ...": the other options the item had, for example "Keep the card open". It runs today's redo with the owner's choice (`recordCorrection` with remedy `redo`, confirmed).
  3. "Just remember for next time": records the rule only.

  All three save a correction rule (today's `CeoCorrected` and correction memory, confirmed). Ada then keeps it as a rule. Text under the buttons: "Ada will remember: <rule in plain words>." The owner can edit the rule before saving.
- **Show the change** (link): shown for code decisions (finish, merge, design approval, conflict, pin bump). It opens the card's diff at the decided commit (today's `cardDiff` in `apps/server/src/commands/approval.ts`, confirmed) or the pull request link. The link target is stored with the decision **(new)**, the same way GWP-20 stores `landed` (commit or PR URL) for "High-risk changes merged without owner approval".

**Second section: "Handled by the team"** (new, section 3): one line per CI, test, pin or merge prompt that did not come to the owner. Example: "PAW-51: CI was red twice (a flaky date test). The tester fixed the test; merged at 14:20. Show the change". These lines have no "Correct this". They are reports, not decisions taken for the owner. A count is shown when there are more than 10: "and 14 more (CI re-runs)".

**Empty state:** "Ada decided nothing for you yesterday." The section stays, so the owner learns where to look.

The report's existing "Needs you" section is unchanged and still comes first.

### 4.3 Decisions that cannot be undone

A decision cannot be undone when its stored action has no inverse (`ceo_actions.inverse IS NULL`, confirmed in `report.ts` `actionsOfDay`), or when undoing it would not bring back what happened. Under involvement levels these are:

| Decision | Why it cannot be undone | What "Correct this" does |
| --- | --- | --- |
| Release to test (switch 9) | The test site already changed | Records the rule, and offers "Release the previous version to test again" (a new release, not an undo) |
| Release to production / publish a release (switch 10, only when handed to Ada) | Customers saw it; a tag or release page is public | Records the rule, and offers "Release the previous version again" when the recipe has it. A published tag is never deleted by Ada |
| Finish or merge into the working branch (section 3, switch 2) | The code is in the branch and others may have built on it | Records the rule, and offers "Ask the team to revert it" (a revert card, linked) |
| DevOps work outside the private space (switch 7) | It ran on a computer | Records the rule, and shows what ran (DevOps' summary) |
| Letting a team member go (switch 6) | Retiring removes the agent. Ada benches first, and a bench can be undone | Records the rule; "Hire again" when it was a retirement |
| Messages and posts outside (owner-reserved `outbound`) | Sent | Records the rule only |

Rules for irreversible decisions:
1. "Go with your recommendations" never acts on them (4.1).
2. They are taken only under an explicit "Ada decides" switch, a level preset, or a hand-over.
3. In the report they show the chip "Can't be undone", and "Correct this" starts with the words "This can't be undone. Tell Ada what you would have done, and she will do that next time." The compensating offer, if any, follows.

## 5. Always yours: nothing can hand these to Ada or the agents

These are not switches. They are listed, locked, under the level choice and in Settings > Ada. No level, switch, standing order or "Go with your recommendations" reaches them:

| Always yours (screen) | How the code enforces it today (confirmed) | What the level adds |
| --- | --- | --- |
| Secrets, sign-ins and provider keys | `HARD_NEVER`: `secrets`. Desk level `secret_access` kinds (provider and AI account sign-ins, deploy secrets, key rotation, app identity) | **(new)** A list of Desk sub-kinds Ada may never resolve, so a `secret_access` item cannot be dismissed under `alert:*` = decide |
| Billing and budgets | `HARD_NEVER`: `billing`, `budget.raise`, `budget.override` | Same new list for `spending` items (`budget_warning`, `budget_paused`, `provider_cap_*`, `size_exception`): Ada may answer only by waiting or pausing (as GW2-06 2.4 says today) |
| Members and permissions | `HARD_NEVER`: `org.members`, `org.security`, `agent.widen_permissions`, `mcp.grant`, `devops.fire`. Desk level `grant` items that need step-up (`STEP_UP_APPROVALS`) | Grant requests stay the owner's at every level |
| This choice itself | `HARD_NEVER`: `ceo.policy`, `ceo.settings`. `updateCeoPolicy` calls `requireOwner` | The level and the switches are part of the CEO policy. Only the owner saves them, and Ada has no action for them |
| Deleting projects or data | `HARD_NEVER`: `project.delete`. Desk level `deletion` | `leftover_containers` and `devops_card_worktree` stay the owner's (open question 6 for leftover test containers) |
| Releases to your live site | Owner-reserved `production_deploy` and `release_publish`. The recipe's `releasedBy` per environment defaults to `owner` | No level preset sets switch 10 to Ada. Only an explicit hand-over with passkey does (GW2-06 ada-14) |

**How "cannot be handed over" is guaranteed (design rule for the build).** The involvement overlay (section 7) may only produce values from the ten switches and the owner-reserved keys in section 6. The overlay function takes the always-yours list as a fixed input that it cannot change. A unit test asserts that for every level × every switch value × "Go with your recommendations" on and off, `evaluatePolicy` still returns `deny` for every `HARD_NEVER` class. The same test asserts that no `secret_access`, `spending` or `deletion` Desk sub-kind is resolvable by Ada, and that switch 10 is "Ask me" unless the stored hand-over is present.

Scenario (c), a Hands-off owner who tries to delegate provider keys or billing: there is no switch for either. In Settings they are locked rows with the reason "Always yours" (board `inv-04`). If he asks Ada in chat, she answers with today's refusal ("it changes who can act, what is spent or what is secret"), and the text points to where he does it himself.

## 6. Mapping table: every switch to today's mechanism

Columns: today's mechanism with its confirmed name, the current value, the value at each level, and whether it exists or needs a new mechanism. **C** = name confirmed in the code on 2026-12-20.

| Switch | Mechanism today (file) | Current value / key | Hands-off | Check-ins | Hands-on | Exists? | C |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 Design approval | Workflow human step `design_gate` (`DESIGN_GATE_STAGE`, `packages/shared/src/workflows/builtin/code-v7.ts`); entered by `enterHumanStep`, approver from `resolveApprover` (`apps/server/src/commands/approval.ts`); project switch `projects.design_gate`; reasons `high_risk` / `card` / `project` (`design-gate.ts`) | Approver `org_owner` (step default); Desk `approval_step` with `data.design`; CEO policy desk `approval:*` = recommend. Ada has **no action** to approve a step | Approver = architect agent, then Ada | Approver = owner (today) | Owner | **Needs new mechanism**: an agent approver for approval steps (follow-up 2) | C |
| 2 Finish without | Desk `requirement_gap` ("Finish anyway" / keep open); owner-reserved `finalize_merge` (`reservedKeyOfDesk`) | `finalize_merge` not in `delegated`; desk `alert:*` = decide but reserved → recommend | `finalize_merge` delegated | delegated | not delegated | Exists (delegation) | C |
| 3 More attempts (budget extension past the cap) | `CEO_STOP_LOSS_ARBITRATIONS` = 3, `ceoArbitrationRefusal`, `STOP_LOSS_EXTENSION` (`apps/server/src/commands/stop-loss.ts`, `packages/shared/src/questions/index.ts`); project `stopLoss` budgets; Desk `stop_loss`, `tester_loop` | Ada arbitrates 3×, then the owner | Cap 6, then Ada cancels or splits | Cap 6 | Cap 3 | **Needs new mechanism**: the cap read from the level instead of a constant | C |
| 4 Environment problems | Desk `environment_problem`; Ada refused in `apps/server/src/ceo/actions.ts` (answer guard) and routed to the Desk in `nextRoute` (`apps/server/src/commands/escalation.ts`) | Always the owner (hard-coded) | Ada answers (fixed / send DevOps) | Ada | Owner | **Needs new mechanism**: lift the two hard-coded refusals when the switch is Ada | C |
| 5 Cancel a card | CEO policy class `card.cancel`; owner-reserved `mass_cancel` | `card.cancel` = recommend; `mass_cancel` not delegated | `card.cancel` decide; `mass_cancel` stays owner | decide; owner | recommend; owner | Exists (policy class) | C |
| 6 Hiring and new roles | Owner-reserved `definition_approval` (Desk `definition`); class `agent.retire`; `agent.hire`/`agent.scale` within limits (`CEO_LIMIT_FIELDS`) | `definition_approval` not delegated; `agent.retire` = recommend; `agent.hire` = decide | `definition_approval` delegated; `agent.retire` decide | not delegated; recommend | not delegated; recommend | Exists (delegation, policy class) | C |
| 7 DevOps outside the private space | CEO class `devops.approve`; owner-reserved `devops_destructive` (Desk `approval:devops`); runner `devopsRequests` ask/auto (`apps/runner/src/policy/schema.ts`, set by `grants.devopsRequests`, CLI `devops requests`); local `ceiling` (docker, mountRoots, containerEgress); workstation holds (`workstation_hold`, A24) | `devops.approve` = recommend; `devops_destructive` not delegated; `devopsRequests` = ask; ceiling local | `devops.approve` decide; `devops_destructive` owner; setup offers `devopsRequests` = auto on this computer; ceiling and holds unchanged | same as Hands-off | as today | Server part exists (policy class). Local part: exists as a setup choice, **never** set from the server. **Needs new mechanism** for Ada to answer workstation holds (follow-ups 3 and 5) | C |
| 8 Release steps (recipes) | Delivery recipe approval `approveRecipe` (owner only, `apps/server/src/delivery/recipes.ts`; Desk `recipe_approval`, `RECIPE_APPROVAL_SUBKIND`); test-services egress `recipeEgress` / `RecipeApproval` (`apps/runner/src/box/recipe-approval.ts`) needs `ceiling.containerEgress` and a Desk click; CEO desk `alert:recipe_approval` = recommend | Owner only | Ada approves, except changes to a production environment, its secrets, `envFile`, `releasedBy` or gate | Ada (same) | Owner | **Needs new mechanism**: a CEO action to approve a recipe, and a change classifier that keeps production changes for the owner | C |
| 9 Release to test | Recipe `releasedBy` per environment (`ReleasedBySchema` owner/ceo/auto, `packages/shared/src/delivery/recipe.ts`); release queue Desk `deploy_release`; CEO class `deploy.run` = decide; desk `alert:deploy_release` = recommend | `releasedBy` default `owner` | Non-production environments with `releasedBy: owner` are released by Ada | Ada | Owner | **Needs new mechanism**: "owner" read as "owner or Ada by level" for non-production targets only. The recipe's own `ceo`/`auto` stay as written | C |
| 10 Release to production | Owner-reserved `production_deploy` (not wired today) and `release_publish` (Desk `ship_release`, `release_failed`); deploy targets with `production`; lint `production_no_gate` | Owner | Owner (hand-over only) | Owner (hand-over only) | Owner | `release_publish` delegation exists. Wiring `production_deploy` to production targets **needs new mechanism** | C |
| Section 3 merges | Owner-reserved `finalize_merge`, `working_branch`; project switches `projects.merge_large_without_approval`, `projects.owner_approval_high_risk` and `mergeGate` (`apps/server/src/commands/finalize.ts`); lean-team step `owner_approval` (`hasOwnerApprovalStep`, `owner-approval-carry.ts`); builder gate `agent_action_gates.action_class = 'merge_push'` | `finalize_merge` owner; `working_branch` Ada; gates ask the owner | Ada answers the approval the gate creates | Ada answers (high-risk: see 11) | As today | Delegation exists. Ada answering `approval_step` / `owner_approval` **needs new mechanism** (same as switch 1) | C |
| Section 3 CI and tests | Desk `ci_blocked`, `flaky_suite`, `regression_loop`, `handoff_check_broken`, `test_environment`, `run_stop_timeout`; desk `alert:*` = decide | Owner's Desk; Ada may triage | Not created on the owner's Desk; reported | Same | As today | **Needs new mechanism**: route to Ada and the report instead of the Desk | C |
| Section 3 pins and conflicts | Desk `submodule_pin` (`apps/server/src/delivery/submodule-pin.ts`), `conflict_unresolved`, `conflict_set_aside`, `main_merge_skipped`, `pr_review_timed_out_twice` | Owner (Desk level `merge`, passkey) | Ada; reported | Ada; reported | As today | **Needs new mechanism**: Ada may resolve these sub-kinds; covered by the `finalize_merge` delegation | C |
| 11 (proposal) Sensitive code | `projects.owner_approval_high_risk`, `HighRiskApprovalSwitch.tsx`, `OwnerApprovalPanel.tsx`, `mergeGate` → `approval` | On (GWP-20 default) | Ada answers the approval | Owner | Owner | The project switch stays; who answers **needs new mechanism** | C |
| Go with your recommendations | `evaluatePolicy` causes `mode`/`desk`/`confidence`/`evidence` → Desk `ceo_recommendation` | Off (does not exist) | On | Off | Off | **Needs new mechanism**: one flag read in `evaluatePolicy` | C |
| Decided for you | `postCeoReport`, `renderCeoReportFallback` (`report.ts`); `recordCorrection` (`corrections.ts`); `undoCeoAction` (`commands.ts`); daily report Desk item `ceo_report` | Section "Decisions the CEO took" | Shown | Shown | Shown (when Ada decided anything) | Mostly exists. "Show the change" link and "Handled by the team" **need new fields** | C |
| Setup choice | `apps/runner/src/setup/first-choice.ts` (A6, one choice under a root ticket); `policyForPreset`, `SAFETY_PRESETS` balanced/strict (`safety-apply.ts`); 12 rows (`safety-rows.ts`); web/desktop `SafetyChoice.tsx` | Balanced (`trustProfile: standard`) | n/a | n/a | n/a | **Needs new mechanism**: an organization step (section 8) | C |

Other owner-reserved matters not among the ten switches (GW2-06 2.4), at each level:

| Owner-reserved key (confirmed) | Hands-off | Check-ins | Hands-on |
| --- | --- | --- | --- |
| `completion_action` | Ada (not wired today) | Ada | Owner |
| `manual_qa` | As today: the person who started the card checks it. It is their own request, not a wait the owner never asked for | Same | Same |
| `outbound` (posting to outside systems) | Ada | Owner | Owner |
| `budget_paused` | Ada (she can wait or pause, never raise) | Ada | Owner |
| `taste_rules` | Ada (not wired) | Owner | Owner |
| `vault_conflict` | Ada | Ada | Owner |
| `repo_create` | Ada | Owner | Owner |
| `mass_cancel` | Owner unless handed over | Owner | Owner |
| `devops_destructive` | Owner unless handed over | Owner | Owner |
| `production_deploy`, `release_publish` | Owner unless handed over (switch 10) | Owner | Owner |
| `working_branch` | Ada (today's default) | Ada | Ada (today's default) |

## 7. Data model and behaviour (for the build cards)

### 7.1 Stored with the CEO policy (new)

One organization-wide setting, stored inside today's CEO policy so it gets the same version, owner-only save and history. It goes in `packages/shared/src/ceo/policy.ts`:

```ts
export const INVOLVEMENT_LEVELS = ['hands_off', 'check_ins', 'hands_on'] as const;
export const INVOLVEMENT_KINDS = [
  'design_approval', 'finish_without', 'budget_extension', 'environment_problem', 'card_cancel',
  'hiring', 'devops_outside', 'recipe_approval', 'release_test', 'release_production',
] as const; // + 'sensitive_code' if open question 3 is yes
const InvolvementSchema = z.object({
  level: z.enum(INVOLVEMENT_LEVELS),
  kinds: z.record(z.enum(INVOLVEMENT_KINDS), z.enum(['ada', 'owner'])),
  /** Switches the owner set by hand (kept or listed when the level changes, 7.2). */
  handSet: z.array(z.enum(INVOLVEMENT_KINDS)).default([]),
  goWithRecommendations: z.boolean().default(false),
});
// CeoPolicySchema gains: involvement: InvolvementSchema.optional()  (absent = hands_on)
```

**Overlay, not rewrite.** The stored `classes`, `desk` and `delegated` stay as the owner set them in GW2-06. The new pure function `applyInvolvement(policy)` derives the effective policy at check time. `evaluatePolicy` and every Desk router use its result:
- For **Hands-on**, `applyInvolvement(p)` returns `p` unchanged. This is the guarantee that existing owners see no difference, and it is asserted by a unit test: deep-equal for `DEFAULT_CEO_POLICY` and for a customized policy.
- A switch at "Ada decides" sets the mapped classes to `decide` and adds the mapped reserved keys to `delegated`. It never overrides a class the owner set to **never**: an explicit never always wins.
- A switch at "Ask me" sets the mapped classes to `recommend` and removes the mapped reserved keys from `delegated`.
- The overlay never touches `HARD_NEVER`, `production_deploy`, `release_publish`, `mass_cancel` or `devops_destructive`. Those change only by the owner's own hand-over (GW2-06 ada-14).

The GW2-06 "What Ada may do" rows that a switch governs show the chip "Set by your involvement level" and link to the switch instead of opening their own modal (board `inv-04`).

The non-policy mechanisms read the effective switch through one server helper, `involvementSwitch(orgId, kind)` **(new)**:
- the approver of `design_gate`, `owner_approval` and `approval_step`
- the stop-loss cap
- the environment-problem guard
- recipe approval
- `releasedBy: owner` on non-production targets
- the section 3 routing

### 7.2 When the owner changes the level after setup

**Decision: the switches move to the new level's preset, except a switch the owner set by hand that is stricter ("Ask me") than the new preset. That one is kept. Looser hand-set switches and hand-overs are listed, and go back unless the owner ticks "Keep".**

Why:
- A level is a promise about how much reaches the owner. Moving to a more involved level must really give that, so looser leftovers go back.
- An "Ask me" the owner set himself is an explicit wish to stay in the loop. Losing it silently on a level change would surprise him.
- Moving to **Hands-on** therefore always returns exactly today's behaviour. That works as a "take everything back" button.
- Ticking "Keep" on a looser item is a hand-over, so it needs the same confirmation as GW2-06 ada-14.

The level-change sheet (board `inv-05`):
- Title: "Change to Check-ins?"
- List "These now ask you:" (switch labels).
- List "These stay as you set them:" (stricter hand-set switches).
- List "You handed these to Ada yourself. Keep them?", one tick box each, off by default.
- Then: "Ada's past decisions and the rules you taught her stay as they are."
- Buttons: "Change to Check-ins" and "Cancel".

Kept in every case: limits, how sure Ada must be, standing orders, correction rules (memories), GW2-06 per-action edits that no switch governs, and the "Go with your recommendations" value. The new level's preset applies to that switch only if the owner never set it by hand.

Moving to a **less** involved level (towards Hands-off) gives Ada more freedom. It asks for the passkey or "Confirm it's you" (GW2-06 question 4, answer c). Moving towards Hands-on never asks (rule G6: saying no never needs a confirmation).

### 7.3 Existing organizations

A data migration writes nothing. A policy without `involvement` reads as Hands-on, and `applyInvolvement` is the identity, so the behaviour is unchanged. Settings > Ada shows Hands-on selected, with the line "This is how Guildwise has worked for you so far."

## 8. Where the choice is asked

### 8.1 First-run setup, next to the A6 safety choice

**Placement.** The A6 safety choice (fr-06, "Choose how careful to be") is **per computer**: it writes the runner's local policy under the first-choice ticket. Involvement is **per organization**: it is in the CEO policy on the server. They are different stores with different owners, so they are shown together but saved separately:
- **First computer of a new organization:** after "Choose how careful to be" comes a new step, **"How involved do you want to be?"**, in the same step list (fr-06b, board `inv-01`). It shows the three levels as cards, Check-ins selected, and the three ticked kinds under it with "Change what comes to you" (board `inv-02`). The "Always yours" list sits under the cards. Button: "Continue". The choice is saved to the organization when setup connects to it, because the passkey step that follows signs it (so a later change needs a passkey, as the safety choice does).
- **Later computers** and organizations that already chose: the step shows one line, "Involvement: Check-ins (set for Pawsome Studio). Change in Settings > Ada.", with no choice.

**How it works with the safety presets.** The level never changes a computer's safety setting on its own. One row is linked:
- Row 2, "When the website asks a DevOps helper for something" (`devopsRequests`), is offered as "Start without asking" when the owner picks Hands-off or Check-ins with switch 7 at "Ada decides".
- It is shown in the "See the 12 settings behind this choice" preview with the note "Because you chose Check-ins". The owner can switch it back there.
- Strict keeps "Ask me first" whatever the level. Strict is a promise about this computer, and the stricter of the two always wins (same rule as ledger 2630cac1: the runner applies the stricter of the organization's policy and the computer's own level).
- The ceiling (row 10) and the A24 holds are never changed by a level.

Board `inv-01` draws the step for Balanced, and `inv-01s` draws the note shown when Strict is chosen: "This computer is set to Strict, so DevOps still asks you here before working outside the private space."

### 8.2 Settings > Ada

GW2-06 has three tabs: What Ada may do, Limits, Only you decide. This design adds a **first tab, "How involved you are"** (board `inv-03`):
- The three levels as a radio list with their one-line descriptions, the current one marked.
- "What comes to you": the ten switches, each with its one-line help, its value as a two-way choice ("Ada decides" / "Ask me") and the chip "Changed by you" when hand-set. Switch 10 shows "Ask me" and a "Hand to Ada..." button instead of the toggle (GW2-06 ada-14 with passkey).
- "Go with your recommendations" as a toggle, with its line.
- "Always yours": the locked list (section 1), each row with a lock and "Always yours".
- Footer as GW2-06: "See what Ada did", "Last changed by ...", and no reset button. Choosing a level is the reset.

Each change saves on its own with 30 seconds of Undo (GW2-06 question 7a). A change that gives Ada more freedom asks for confirmation, and with the passkey if GW2-06 question 4 is c. Taking freedom away saves straight away.

Admins see the tab read-only. Members have no access. Both are as GW2-06 ada-17 and ada-18.

On the phone, Settings > Ada gets a fourth row, "How involved you are", first in the list. It opens one screen with the same parts stacked.

## 9. The three scenarios, answered

**(a) A new user picks the default in the installer.**
1. Setup shows "Choose how careful to be" with Balanced selected. The owner continues.
2. "How involved do you want to be?" shows Check-ins with Release to production, Hiring and new roles, and Design approval ticked. The owner continues.
3. Row 2 of the safety settings becomes "Start without asking" on this computer (shown in the preview).
4. The passkey is created.
5. The organization's CEO policy gets `involvement: { level: 'check_ins', kinds: {...preset}, goWithRecommendations: false }`.

From then on CI, merges, environment problems and stuck-card extensions go to Ada and the team. Designs the gate stops, new roles and production releases come to the owner's Desk.

**(b) A Check-ins owner with "release to production" on "Ask me" and "Go with your recommendations" on, while Ada cancels a card and CI goes red.**
- Cancel a card: switch 5 is "Ada decides" at Check-ins, so she cancels it. The cancel is in "Decided for you" with her reason, "Correct this" (Undo reopens the card through today's `reopen-card` inverse) and no "Show the change" (not code). If the owner had set switch 5 to "Ask me", "Go with your recommendations" would not lift it, and the cancel would be a Desk recommendation.
- CI goes red: never asked at Check-ins (section 3). Ada re-runs CI or sends the card back to the builder. It appears under "Handled by the team" with "Show the change" once the card merges.
- Release to production: still "Ask me". The release waits on the owner's Desk with Ada's recommendation. "Go with your recommendations" does not lift it, because it is a switch set to "Ask me" (cause `reserved`) and because a release cannot be undone (4.3).

**(c) A Hands-off owner tries to delegate provider keys or billing.** Impossible. There is no switch, and the rows are locked as "Always yours". The overlay cannot reach `HARD_NEVER` or the never-resolvable Desk kinds, and a test asserts it (section 5). A chat request to Ada gets today's refusal with where to do it.

## 10. Risks

1. **Passkey-level items answered without a passkey.** GWP-261 makes merges, releases, grants, spending and deletion "Needs your passkey". If Ada answers a merge, no passkey is used for it. Mitigation: the owner's passkey is asked once when he gives Ada more freedom (level change towards Hands-off, a switch set to "Ada decides", a hand-over). Each such Ada decision is then listed in the report. Spending, deletion and grant items are not handed over at all (section 5).
2. **Runaway loops at Hands-off.** Extensions are capped at 6. Ada's limits (actions an hour, actions on the same thing a day) still apply, and "Go with your recommendations" does not lift a reached limit.
3. **Local trust boundary.** The server must never relax a computer's local policy. Only the setup step on that computer, or a passkey on that computer, changes `devopsRequests`, and the runner keeps the stricter of the two.
4. **Self-escalation through recipes.** Ada may not approve a recipe change that touches a production environment, `releasedBy`, a gate, secrets or `envFile` (switch 8). Otherwise she could hand releases to herself.
5. **GWP-20 regression.** High-risk merges become Ada's at Hands-off. Open question 3 decides whether Check-ins asks the owner about them.
6. **GW2-06 is still a draft awaiting the owner.** This design assumes its answers 4c (passkey for loosening) and 7a (save each change). If the owner answers differently, sections 7.2 and 8.2 follow those answers.

## 11. Open questions for the owner (decide before the build cards start)

1. **Default level for new users.** a) Check-ins with release to production, hiring and new roles, and design approval ticked; b) Hands-off; c) Hands-on. **Recommend a** (1.1).
2. **What a level change keeps.** a) Stricter hand-set switches are kept, looser ones go back unless ticked (7.2); b) a level change resets everything; c) a level change keeps everything set by hand. **Recommend a.**
3. **Sensitive code (high-risk merges, GWP-20) as an eleventh switch?** a) Yes: Hands-off Ada, Check-ins Ask me (ticked), Hands-on as today; b) no, it is part of "merges", Ada at Hands-off and Check-ins; c) no, always the owner's. **Recommend a.**
4. **Stuck cards at Hands-off: how many extensions before Ada must cancel or split?** a) 3 more (6 in all); b) no extra cap beyond her daily limits; c) 3 (as today, then the owner). **Recommend a.**
5. **"Go with your recommendations" at Hands-off: on by default?** a) Yes; b) no, off at every level. **Recommend a.** Hands-off means "don't wait for me".
6. **Kept prompts that create things on your code account** (repository has no first commit, no main branch set) and **leftover test containers:** a) stay the owner's at every level; b) Ada at Hands-off. **Recommend a** for the first two (they use the owner's code account). **Recommend b** for leftover test containers only: they hold no owner data.
7. **Ada's suggestion to move up a level after 14 days without corrections:** a) yes, one line in the report; b) no. **Recommend a.**
8. **Where the setup step sits.** a) After "Choose how careful to be", first computer only (8.1); b) in the organization part of setup (fr-01 / fr-02 hub) as its own step. **Recommend a.** The card asks for it next to the A6 choice, and the passkey that follows signs it.
9. **GW2-06 open questions 4 and 7** must be answered first. This design assumes 4c and 7a.

## 12. Follow-up cards (titles and scope only; none created)

1. **Involvement levels: build.** Shared: `InvolvementSchema` in the CEO policy and the pure `applyInvolvement` overlay, with the identity guarantee for Hands-on and the always-yours test (section 5). Server: `involvementSwitch(orgId, kind)` and its use in the stop-loss cap, the environment-problem guard, recipe approval, `releasedBy: owner` on non-production targets and the section 3 routing. Also the "Decided for you" and "Handled by the team" report sections with the "Show the change" link. Web: the "How involved you are" tab in Settings > Ada, the level-change sheet and the report entries. Runner and desktop: the setup step next to the A6 choice and the row 2 link. Size: large; several build cards by area (shared+server policy, report, web settings, setup).
2. **Architect design approval.** An architect agent (not the card's own designer) can be the approver of the `design_gate` step when switch 1 is "Ada decides". It reviews the design report against the card. It approves or sends back with a comment, and Ada confirms or escalates. The decision lands in "Decided for you" with "Show the change" linking the design report. It also covers Ada as the approver of `approval_step` and `owner_approval` (lean team) for the section 3 merges and the sensitive-code switch.
3. **Ada directs DevOps.** Ada answers environment problems (switch 4) and DevOps approvals (`devops.approve`, switch 7): she says "fixed" or sends DevOps with a clear request, and follows it to the end. This needs the two hard-coded owner refusals lifted behind the switch. It never covers `devops_destructive` without a hand-over. Related open cards: GWP-348 and GWP-349 (question shifts and "Ask the CEO" hooks) touch the same "who answers a wait" idea but not the same code.
4. **Ada as operator with memory.** Correction rules from "Correct this" become first-class operating rules. They are shown in Settings > Ada ("Rules you taught Ada"), editable and retirable, and are cited in her decisions and in the "why" of each report entry. It also covers the 14-day "move up a level" suggestion. GWP-350 (Ada sees draft cards) is related; this design does not assume any change in her search scope.
5. **Maintenance permission on the owner's computers.** A per-computer permission, given with a passkey on that computer, that lets Ada's approval stand for the local yes on A24 workstation holds and DevOps work outside the private space. It is bounded by the computer's ceiling and never covers deletion, secrets or live systems. Until it exists, switch 7 at "Ada decides" covers only what the website asks DevOps (`devopsRequests` = auto) and the server-side DevOps approval. Holds still need the owner on that computer.

## 13. Words (glossary additions to GW2-06 section 5)

- **Involvement level:** how much comes to you: Hands-off, Check-ins or Hands-on.
- **What comes to you:** the ten kinds of decision you can keep ("Ask me") or leave to Ada ("Ada decides").
- **Go with your recommendations:** Ada acts on what she would have suggested, except what can't be undone and what you keep.
- **Decided for you:** the part of Ada's daily report that lists what she decided in your place.
- **Handled by the team:** the part of the report that lists CI, test and merge problems the team fixed without asking you.
- **Always yours:** things no level or switch can hand to Ada.
