# GWP-311: Smarter Ada, the CEO abilities gap list (2.0)

This file has two parts:

- **Part A** is the note. Publish it unchanged, from the line `<!-- NOTE START -->` to `<!-- NOTE END -->`, titled **"Smarter Ada: CEO abilities gap list (2.0)"**.
- **Part B** explains how to deliver the note and check it, and lists the assumptions about GWP-306.

No code, configuration, prompt or policy changes in any repository.

---

# Part A: the note

<!-- NOTE START -->

# Smarter Ada: CEO abilities gap list (2.0)

**Question.** Where did Ada have to say "I can't", or hand work back to the owner, and which new abilities would remove most of that? This is a list for review only. Nothing on it is built yet.

## Sources searched, date range, unreadable sources

| Source | How it was read | Range | Read? |
|---|---|---|---|
| Vault decision notes `projects/gwp/decisions/` (organisation vault) | all 134 notes; every one was answered by the owner, so each one is a case that reached him instead of being settled by Ada | 2026-12-01 to 2026-12-18 | yes |
| Requirements ledger (desk answers, incl. every `Answer (CEO decision, Ada)`) | `aom ledger search` for: "CEO decision", "I cannot", "CEO decision owner must", "DevOps tried 2 times to combine", "aom devops is refused" | 2026-12-02 to 2026-12-18 | yes (search hits only, not a full export) |
| CEO design docs `docs/design/ceo-agent.md`, `ceo-agent-v3.md` (and `ceo-front-door.md` for origins) | read | working branch at `9b0cf8bd2` (2026-12-18) | yes |
| Policy model `packages/shared/src/ceo/policy.ts`, actions `apps/server/src/ceo/actions*.ts`, `gateway.ts`, `routing.ts`, `report.ts`, `brief.ts`, `decisions.ts`, `apps/server/src/commands/escalation.ts`, `conflict-attempts.ts` | read | same commit | yes |
| CEO desk items (the `ceo_decision` review items, recommendations, corrections and undos in `ceo_actions`) | **not readable.** `aom ceo show/search` works only in CEO shifts, and agent shifts have no desk access | n/a | **no** |
| CEO chat transcripts (owner chat with Ada) | **not readable** from agent shifts | n/a | **no** |
| CEO daily reports (`alert/ceo_report` desk items, "Things you keep asking me") | **not readable.** Only the code that builds them (`report.ts`) was read | n/a | **no** |

Because the chats, desk items and daily reports could not be read, every case below comes from the ledger or the vault. The counts are lower bounds. One way to fill the gap: the owner asks Ada in her chat to list her refusals since 2026-12-01 with `aom ceo search desk`, and the results are added here.

## Today: what Ada can do and how it is classed

Source: `packages/shared/src/ceo/policy.ts` (`ACTION_CLASSES`, `DEFAULT_CEO_POLICY`, `OWNER_RESERVED_KEYS`, `HARD_NEVER`, `evaluatePolicy`) and `docs/design/ceo-agent-v3.md` §3–§6. The server decides every action, never the prompt. **decide** means Ada acts and reports, and the owner can undo. **recommend** means an Approve/No card for the owner. **never** means refused.

| Area | Action classes (default mode) |
|---|---|
| Desk | `desk.answer_question` (decide, needs cited ledger evidence), `desk.triage` (decide), `desk.resolve_notice` (decide). Desk modes: `question:*` and `alert:*` decide. `approval:*` and `escalation:*` recommend, except the loop, stop-loss and repeat items, which are decide. |
| Cards | `card.release`, `release_backoff`, `reassign`, `move` (to any agent or manual stage), `raise_model`, `send_to_tester`, `reprioritise`, `create_via_ba` (BA drafts), `specify`: all decide. `card.cancel`: recommend. `backlog.manage`, `pr.request_size_exception`: decide |
| Shifts and agents | `shift.stop`, `agent.pause/resume/change_model/change_seniority/allow_list/hire/bench/scale`, `hr.apply_recommendation`: decide. `agent.move_workstation`, `agent.retire`: recommend |
| DevOps and deploys | `devops.request` (non-destructive): decide. `devops.approve`: recommend. `deploy.run` (through an approved recipe): decide |
| Rules and memory | `standing_order.propose`, `memory.write`, `order.invoke`: decide. `standing_order.activate/retire`: recommend |
| Talking | `message.agent`, `notify.owner`: decide |

**Owner-reserved (always recommend unless the owner delegates the key):** `completion_action`, `manual_qa`, `finalize_merge`, `outbound`, `production_deploy`, `devops_destructive`, `budget_paused`, `definition_approval`, `taste_rules`, `vault_conflict`, `repo_create`, `mass_cancel`, `working_branch` (delegated by default), `release_publish`.
**Hard never (no action exists):** CEO policy and settings, members, security, billing, secrets, widening agent permissions, MCP grants, project deletion, firing DevOps, raising or overriding a budget.

**Where Ada can act.** `aom ceo` works only in a CEO wake shift (`ceo`) or a chat turn (`chat`) (`gateway.ts` `ceoCallContext`). When a question reaches Ada through the escalation chain, she answers it in a **question shift**, and there only `aom answer` and `aom escalate` are accepted (`escalation.ts` `applyQuestionReport`). In that shift none of the actions above are available. This is the root of most "I cannot … from this shift" answers below.

### Where the docs and the running code disagree (noted, not resolved)

1. **Class names and set.** The v3 doc's class table (`answer_agent_question`, `card_create`, `automation_create`, `security_and_people`, …) does not match `ACTION_CLASSES` in the code. The code has no `automation_create`: Ada can only *suggest* an automation in the daily report ("Things you keep asking me").
2. **Working-branch questions.** The doc says `answer_working_branch` is recommend. In the code, `working_branch` is owner-reserved but delegated by default, so Ada decides it.
3. **Completion action.** The doc says `never`, locked. In the code it is an owner-reserved key: recommend, and the owner can delegate it.
4. **Unresolved conflicts.** The doc puts `conflict_unresolved` under the locked `finalize_approval`. In the code `reservedKeyOfDesk` does not map it to any reserved key. It is `escalation:*`, so recommend, and pinned.
5. **Desk answers.** v3 §4.2 has Ada answer desk items with `aom ceo answer` and the full verb set. In the running code, questions routed to her down the escalation chain are answered in a question shift that has no `aom ceo` verbs.
6. **What is held for Ada.** v3 §5.1 wakes Ada on every desk item. `routing.ts` holds only non-urgent items for her. Blocking, pinned and non-alert items reach the owner at once.
7. **Environment problems.** No doc mentions it, but `applyQuestionReport` refuses *any* answer to an `environment_problem` item ("decided by the owner").
8. **Limits.** The v3 `caps` (`hiresPerDay`, `firesPerDay`, `answersPerHour`, …) differ from the code's `CeoLimitsSchema` (`maxHiresPerDay`, `maxActionsPerSubjectPerDay`, `maxWakesPerHour`, …).

## Proposed new abilities (7)

Each ability gives its policy class (decide or recommend), its risk with the way to undo it, a rough size, and its dependencies. None of them touches an owner-reserved key or a hard-never action.

### 1. Record a card dependency (block or unblock on a REF)
Ada runs the equivalent of `aom block --on dependency <REF>` (and its removal) on any card, so that a card she rules must wait is parked on the right card. Today builders and testers cannot run `aom block`, and Ada has no action for it. As a new class, `card.block_dependency`, it goes through the same server command the planner, architect and BA use.
- **Evidence (5 cases):** 2026-12-08, vault `…/2026-12-08-ada-named-gwp-162-as-the-core-card-i-cannot-reco-c6cb03.md`: "Ada named GWP-162 as the core card. I cannot record the block". **The owner recorded it.** 2026-12-08 `…gwp-152-rework-…-34b914`, the owner: "Core card opened and GWP-152 blocked on it". 2026-12-08 `…gwp-154-needs-one-core-addition-…-dd477a` (owner). 2026-12-10 ledger `b3edadaf` (GWP-220), Ada: "Then run aom block --on dependency <REF> … with the real REF". 2026-12-10 vault `…gwp-220-is-back-at-finalize-…-cd8a38`: the owner keeps GWP-220 parked until the release exists.
- **Class:** decide. **Risk:** Low. A wrong block only delays a card. Undo: remove the dependency, and the card is released.
- **Size:** S. **Dependencies:** none. In a question shift it also needs ability 2.

### 2. Act while answering a routed question
When a question reaches Ada down the escalation chain, she can use her read verbs (`show`, `search`, `snapshot`) and her `aom ceo act` actions in the same turn, then answer. Example: she moves the card back to Build, files the DevOps request, or asks the BA for the card, instead of writing "someone should …". Each action still goes through `evaluatePolicy` with its own class, mode, limits and reserved keys. Nothing is widened.
- **Evidence (6 cases):** 2026-12-10 ledger `b3edadaf` (GWP-220): "I cannot create cards or hand out a REF from this shift". Ledger `87d6d53d` (GWP-222): "it needs a card, which I cannot create from this shift". Ledger `7bbe1aa3` (GWP-1): "I can't install it from my shift". Ledger `3c45cef8` (2026-12-10, GWP-220 tester): "You said to ask devops, but 'aom devops' is refused for testers". **The owner answered.** Ledger `9d7adb1b` (GWP-27): Ada rules "send GWP-27 back to Build", but cannot move the card herself. 2026-12-16 vault `…gwp-264-needs-evidence-i-cannot-read-from-a-desi-e8e27a`: the architect could not read a desk item, and the owner pasted the thread lines. Ada could have quoted them.
- **Class:** decide. The channel adds no authority, and each action keeps its own class. **Risk:** Medium. More actions per question, and they run on outside (agent) text. Mitigation: mark these calls `untrustedOrigin` (staffing, standing orders and deploys then become recommend), and keep the per-subject limit. Undo: the existing per-action undo in the Activity log.
- **Size:** M (a question-shift token that `ceoCallContext` accepts for Ada, plus the brief). **Dependencies:** none. It unlocks 3 and 5.

### 3. Open a follow-up card and hand back its REF in the same turn
Ada already asks the BA for draft cards (`card.create_via_ba`, decide), but the REF arrives later, so she "will not invent one". The new ability creates the draft card at once with a REF, specification still to come. It links the card to the subject (a dependency through ability 1, or a note in the thread) and returns the REF in her answer.
- **Evidence (4 cases):** ledger `b3edadaf` (2026-12-10, GWP-220): "I cannot create cards or hand out a REF … so I will not invent one". 2026-12-10 vault `…gwp-220-is-at-finalize-again-…-6dbcb1`: the question was "Here is the core-release card REF to block on", and the owner answered. 2026-12-08 vault `…34b914` and `…dd477a`: the owner opened the core cards himself. Ledger `87d6d53d` (GWP-222): the revert card was left to "the BA or DevOps".
- **Class:** decide (same as `card.create_via_ba`, draft only). **Risk:** Low. A stray draft card wastes nothing until it is specified. Undo: cancel the draft (`card.cancel` is recommend, and one card is under `mass_cancel`).
- **Size:** M. **Dependencies:** ability 1. When the request comes from her chat ("open that one too"), it needs GWP-306.

### 4. Route an unresolved merge conflict back to the builder
"DevOps tried 2 times to combine the card's branch" raises `escalation:conflict_unresolved`, pinned, recommend. The card is already in Rework, and the item only asks *who* combines the changes. Ada would decide "the builder (or the original builder) resolves it", reassign or release the card, and note it on the thread.
- **Evidence (6 cases):** vault 2026-12-03 `…fc3dd4` (GWP-32), 2026-12-08 `…ac6413` (GWP-139), 2026-12-16 `…c3c9bb` (GWP-236), 2026-12-17 `…9bbfbc` and `…b1bf7d` (GWP-236). All five were answered by the owner, with "Send to builder", "owner rule, twice before". Ledger `c9c65109`: Ada once decided the same thing for GWP-32.
- **Class:** decide (a desk mode `escalation:conflict_unresolved` = decide, with the existing `card.reassign` and `card.release`). **Risk:** Low. Worst case, the wrong agent gets the rework. Undo: reassign. **Note:** if the owner reads this item as `finalize_merge` (docs/code disagreement 4), the ability moves to the out-of-scope list below.
- **Size:** S. **Dependencies:** none.

### 5. Have DevOps run a named evidence job and post the result on the card
Builders, testers and reviewers cannot run `aom devops`, so outside-the-sandbox evidence ends up with the owner: real Docker runs, an E2E project run outside the sandbox, a base-commit comparison. Ada would file a non-destructive DevOps request with the exact commands and the card worktree, wait for it, post the output on the card thread, and then answer the question.
- **Evidence (9 cases):** 2026-12-18 ledger `a7f1e7ea` and `d98e3cf9` (GWP-278): "aom devops refuses for this role"; the owner ran both Docker runs himself. Ledger `37fcff0b` (2026-12-09, GWP-183), `79f11478` (GWP-175), `b1c13ec4` (GWP-170), `771d9d2c` (GWP-165), `a25d87b5` (GWP-108): "Can the owner run …". Ledger `4829f884` (2026-12-09, GWP-202). Ledger `3c45cef8` (GWP-220). **The owner answered all of them.**
- **Class:** decide (`devops.request`, non-destructive). Destructive steps still need `devops.approve` (recommend). **Risk:** Medium. It spends DevOps time, and a wrong command could give misleading evidence. Undo: cancel the request. A posted result is information, not a verdict.
- **Size:** M. **Dependencies:** ability 2 (when the question reaches Ada in a question shift).

### 6. Repair an environment problem through DevOps, then propose "fixed: re-run"
Today any answer to an `environment_problem` item is refused, so the owner diagnoses, fixes and answers "It is fixed: re-run". Ada would read the runner diagnostics she already has in owner turns (`aom runner logs`, `aom ceo diag`), file the repair as a DevOps request, and, once DevOps reports it done, put "fixed: re-run" (with the DevOps evidence) on the desk as a one-click recommendation.
- **Evidence (≥ 17 cases):** "It is fixed: re-run" or "Try again" answers by the owner in the vault: 2026-12-02 (7× `base-branch-development-not-found-*`, 3× `pushing-development-failed-*`), 2026-12-06 (`…6c362e`, `…1d4f10`, `…9f0b98`, `…484540`, `…9cbf2c`), 2026-12-08 (`…ae0e0d`, `…937fa8`, `…13f4eb`, `…b08198`, `…f7804a`), 2026-12-10 `…4b8be6`, 2026-12-17 `…33e8ac`, 2026-12-18 `…8deaa9`. Ledger `189c2de4`: "Can the check sandbox be given a writable ~/.cache …".
- **Class:** recommend. The server's owner-only rule stays, and the owner approves Ada's prepared answer. **Risk:** Medium. A "fixed" that is not fixed costs one failed re-run. Undo: the item is raised again by the next failure.
- **Size:** M. **Dependencies:** ability 5's request plumbing.

### 7. Propose letting a handoff through when its checks failed only because of the environment
The runner refuses handoffs when its checks fail for environment reasons (EROFS temp roots, missing `node_modules/.bin`, a timed-out suite), and the owner waives them. Ada would compare the failing files with the card's diff and the builder's own evidence. When none of the failures touch the change, she recommends "accept with these failures named as environmental", and lists the files to re-check before merge.
- **Evidence (≥ 12 cases):** owner answers in the vault: 2026-12-06 `…6edff2` "Waive the environment-bound failures", `…a57b84`, `…85e0c5`, `…6bf1d8`, `…2303c3`, `…1de480`, `…c1d69a`, `…4ee671`, `…b3293c`, `…9fded2`. 2026-12-08 `…ec5d60`, `…2fa0c0`. 2026-12-16 `…bcf37f`. 2026-12-18 `…8ed52b`, `…cca7a9`. Ledger `2f3b6630` (GWP-266).
- **Class:** recommend. It overrides a quality gate. **Risk:** High. A real regression could pass as "environmental". Undo: before merge, send the card back to Build (`card.move`). Review, test and the `finalize_merge` reservation still stand after it.
- **Size:** M. **Dependencies:** 6 (the same diagnosis).

## Cases dropped

**Already covered by an existing ability (not proposed):**
- Waiving the browser E2E when Playwright is missing: 15+ owner answers 2026-12-02 to 2026-12-09. Since mid-December Ada rules these herself (ledger `bdccd8c0`, `c1e8559f`, `202a681a`, `4a20e396`), using `desk.answer_question`.
- Re-queueing Finalize after the sign-off rewrite race: owner answers for GWP-60, 61 and 66 on 2026-12-05. Ada now decides these (ledger `3d3314d7`), using `card.release`.
- Extending a card's budget after stop-loss: owner ×3 for GWP-236 on 2026-12-17. Ada decides it for GWP-250 (ledger `f5ba17fe`, `684d1da8`), desk mode `escalation:stop_loss` = decide.
- Product, design and wording questions (GWP-7, 15, 27, 31, 121, 141, 149, 237, 261, …): `desk.answer_question`. The owner answered because there was no ledger evidence yet, not for lack of an ability.
- Repeated jobs that should become rules: `standing_order.propose` (decide) exists. No case could be cited, because the daily reports were not readable.

**Solved by GWP-306 (conversation context), not proposed:** no chat transcript could be read, so no case was found. Any case where Ada lost an earlier chat turn ("add the second one too") belongs to GWP-306. The chat-originated form of ability 3 depends on it.

## Out of scope: owner-reserved (listed, not proposed)

| Case | Reserved key or hard never |
|---|---|
| GWP-45 finalize, ledger `f57b047a` (date not shown in ledger): "I am not overriding the guard … The owner's approval is the control" | `finalize_merge` |
| GWP-220 merge hold, ledger `b3edadaf`, `4584b3e0` | `finalize_merge` |
| Manual QA left to the owner (GWP-40 `7a8305a7`, GWP-13 `7a814aec`, GWP-3 `42e3895a`) | `manual_qa` |
| SHA-256 pins and trust-list entries (GWP-7, 65, 69, 186, 242, 247: vault `…a68d4c`, `…01b496`, `…23e2e6`, `…ff9a81`, `…b30db0`) | hard never: `org.security` / trust (a person approves pins) |
| Code-signing certificate choice (GWP-268 `…406c99`) | hard never: `billing` / `secrets` |
| Uploading the owner's own design files to the vault (GWP-232 `…2119f7`) | owner material. There is no reserved key, but Ada does not hold the files |

## Proposed build order

1. **Record a card dependency (1):** Size S, Low risk, no dependency. 3 of the other abilities use it.
2. **Route unresolved merge conflicts to the builder (4):** Size S, Low risk. The owner's rule already exists and was repeated 5 times.
3. **Act while answering a routed question (2):** this fixes the root cause of most "from this shift" refusals, and 3 and 5 need it.
4. **Open a follow-up card with its REF (3):** Low risk. It closes the loop between 1 and 2.
5. **DevOps evidence jobs (5):** 9 owner hand-offs. Medium risk, and it needs 2.
6. **Environment repair, then "fixed: re-run" (6):** the largest group of cases (≥ 17). It stays a recommendation, and it builds on the plumbing from 5.
7. **Let environment-only check failures through (7):** many cases (≥ 12), but it is the highest risk (it overrides a gate), so it comes last, as a recommendation only.

<!-- NOTE END -->

---

# Part B: how to deliver the note (for the builder)

This is a docs card. There is no code, no test, and no change to any CEO setting.

1. **Re-check the evidence.** Run `aom ledger search` for each ledger id cited above, and open each cited vault note, to confirm it shows Ada declining or the owner doing the work (test plan item 3). If a cited case does not hold, drop it and lower the count. Keep at least one case per ability. Do not add new cases you cannot cite.
2. **Fix one open detail.** The date of ledger `f57b047a` (GWP-45) is marked "2026-12-10?" because the search result has no date. Put in the real date from the card thread, or write "date not shown in ledger".
3. **Commit.** Commit this report as `docs/investigations/GWP-311-smarter-ada-broaden-what-the-ceo-can-do-list-first.md` on the card branch. No other file changes in GuildwiseHQ, and none in Guildwise-Cloud.
4. **Publish.** Copy Part A (between the markers) to a file in your scratch directory and run `aom publish --file <that file> --title "Smarter Ada: CEO abilities gap list (2.0)"`. If `aom publish` is refused for your role, do not write into the vault or put the note anywhere else. Ask with `aom question --topic tooling` and give the scratch path. Then the BA records it at Finalize (`aom investigation record`) and links it from GWP-311.
5. **Length.** Part A is about 3 pages. Keep it short and do not add sections.
6. **Quotes.** Use short quotes only, with no secrets or tokens, and no personal names except agent handles. Refer to the owner as "the owner".

**Acceptance criteria and where the note meets them**

| Criterion | Where |
|---|---|
| One note, published via `aom publish`, linked from GWP-311 | Part B step 4 |
| A "Today" section citing the docs and the policy model | "Today: what Ada can do …" |
| 5 to 10 abilities | 7 abilities |
| Each ability has a description, cited evidence, case count, class, risk with undo, size and dependencies | every ability section |
| No owner-reserved change; such cases listed apart | "Out of scope: owner-reserved"; ability 4 carries a note |
| GWP-306 cases marked | "Solved by GWP-306" plus the dependency on ability 3 |
| Ranked order with reasons | "Proposed build order" |
| Sources, date range, unreadable sources | first table |
| No code or policy change | Part B step 3 |

## Assumptions about unlanded dependencies (GWP-306)

- GWP-306 makes Ada's CEO chat and intake chat keep earlier turns. It adds no new actions and no policy change (its spec says so). So no ability on this list re-proposes context-keeping. If GWP-306 changes scope, recheck abilities 2 and 3.
- GWP-306 affects chat turns only, not question shifts. The "from this shift" refusals (ability 2) are therefore not solved by it. If GWP-306 also changed question shifts, recheck ability 2.
- No chat transcript could be read here. After GWP-306 lands, a short follow-up may add chat cases. The list then gains cases, not abilities.
