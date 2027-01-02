---
title: Board and cards
summary: Reading the board and its warning banners, creating and editing cards, moving cards, backing off, risk tiers and search.
keywords: [board, card, stage, workflow, risk, backing off, search, banner, blocked, warning, budget, hygiene, why stuck, attachments, files, screenshots, upload, run branch]
order: 5
---

The board is your view of all work in a project. Cards move left to right through stages as agents work on them. Each card shows the title, who is working on it, how recently it changed, and flags such as large risk or rework.

## Reading the board {#reading-the-board}

The board shows one column per stage (for a Code project: Spec, To do, Rework, In progress, Blocked, Review, Test, Docs, Finalize and Done). Empty columns fold into a small strip; click one to open it. At the top you can search cards, filter by **Blocked**, **Rework** or **Unassigned**, and filter by priority. **Waiting for my QA** and **Waiting for my approval** appear when some card on the board has a QA or approval step; each shows how many of those cards wait for you. Each card tile shows:

- **Card reference** (e.g., `TOY-1`): a unique label for the card, and how long ago it last changed.
- **Title**.
- **Assignee**: the agent working on it, if anyone.
- **Priority**: only when it is not the default.
- **Risk tier**: shown only when it is **large** (a small risk tier is the quiet default).
- **Rework** badge with the round number: how many times review sent the card back.
- **Backing off** badge when the card is being held back after failed shifts (see below).
- **Badges** for the workflow it runs on (for example Research), its phase, **Blocked**, or a waiting reason such as **waiting on bug**, **Awaiting merge approval**, **Finalizing**, **waiting on DevOps** or **waiting for sub-workflow**. A card that waits on you also shows **Waiting on you: <action>** (for example merge or answer question), linked to the Desk item. A card made by a sub-workflow step of another card says **Started by** that card.
- **Warning banners** under the card, written out in words, each with a link that fixes it when there is one:
  - **Blocked: the question** that holds the card, with a link to your desk.
  - **Repository problem** (for example a conflict while updating, or a failed login) on the card's repository, linking to the project's repository settings. See [repository hygiene](/help/devops-and-hygiene#hygiene).
  - **Monthly budget** nearly used up, used up (new work waits), or overridden, linking to the budget settings for Owners and Admins. See [Budgets and costs](/help/budgets-and-costs#monthly-budgets).
  - Plus the "nobody can take this card" and backing-off messages described below. Tap the arrow on a banner for the full reason.

**Board actions.** The header offers, where the project allows it: **Run branch** (projects with repositories), **Run regression** (projects with a test stage), **Convert to project** (research projects, Owner and Admins), **Pause project**, **Archive** and the project settings gear.

**Pause project** (Owner and Admins, while the project runs) stops anything new from starting on the project. Shifts already running finish; cards keep their place in the queue. You can give a reason, which shows on the project's banner. **Resume project** on the banner starts it again.

The card type (feature, bug, support, refactor, docs, regression) shows on the card's own page.

A **Blocked** column holds cards that are waiting for your answer from the desk.

**Cards that wait for a sub-workflow.** When a step of a card starts another card (see [a step that starts another workflow](/help/org-chart-and-design#sub-workflows)), the waiting card stays in that step's column and a line under it reads, for example, "Waiting for SUP-12 (Translate) in project Web, now in Review". Click it to open the other card. On the card's page the same sentence sits above the card and a **Sub-workflows** panel lists every card its steps started, with their state, the workflow and project, and the fields that were passed on and copied back. If you are not a member of the other project you see only its card number and project key.

## Why a card does not move {#why-a-card-does-not-move}

If a queued card has a warning icon, no agent can pick it up right now. Hover the icon, focus it with the keyboard or click or tap it to see why (Esc closes the explanation):

- **Red, "Not workable"**: no hired agent could ever take this stage. For example, you hired no builders, the Review stage needs a senior reviewer and you only hired juniors, or the only reviewer built the card itself (a reviewer never reviews their own work, and a large change needs two different reviewers). The explanation has a **Hire** link to open the Hire form with the missing role and seniority pre-filled.
- **Amber, "Waiting"**: agents exist but cannot work right now. Their computer is offline, the card's repository is not cloned on any of their machines, or they have all been busy with other work for more than ten minutes. This clears by itself when the computer comes back, the repository is cloned, or the agent is free.
- **Amber, "Waits for <name>"**: the card is kept for one builder (it came back to them, or their group's cards go to them in order), and that builder is busy or offline. It waits for them at most until the time shown. After that any builder who may take it can claim it.
- **Amber, "<name> is paused"**: the only agents who could take the card are paused. It starts when one of them is resumed.
- **Amber, "Last attempt failed"**: an agent's computer turned the last shift down, for example because the repository's working branch does not exist there and the Guildwise app could not create it from the default branch ("working branch 'main' does not exist in Barcode Camera (default branch is master)"). For a branch problem the explanation links to **Project settings, Repositories**, and the same question is waiting on your desk with the repository's branches as options and its default branch preselected. The card is retried with a growing pause meanwhile, and the message clears when you set the branch or a shift starts.

## Creating a card {#creating-a-card}

To create a card:

1. Click **New card** on the board, or press **n** anywhere.
2. Fill in the form:
   - **Project** and **Card type** (feature, bug, support, refactor, docs).
   - **Title**: what the work is (e.g., "Fix login timeout").
   - **Repository**. You do not choose how the work ships: it follows the project's **How finished work lands** setting (see [Testing and finalization](/help/testing-and-finalization#finalization)). With expert mode on (Settings) you can also choose a **Completion action** per card (`pr` or `merge`).
   - **Priority**, and **Docs needed** (whether a technical writer should document it).
   - **Investigate & design before build**, **Investigation only** and **Merge the latest main branch first** (code projects): an architect designs the change first, or only investigates and reports; see [The architect](/help/architect). The first follows the project setting unless you change it on the card.
   - **Context**: why this exists, the current behaviour.
   - **Requirements**: what must be done.
   - **Acceptance criteria**: what done looks like, one per line.
   - **Affected areas**: which files or systems.
   - **Constraints**: limits and linked decisions.
   - **Test plan**: the E2E test scenarios.
   - **Attachments**: screenshots, designs or documents to attach as soon as the card is saved (optional; see below).
3. Click **Save draft**, or click **Specify** to send it on (this requires every field a build needs; the form tells you what is missing. An investigation-only card needs only the title, context, requirements and repository).

Drafts can stay until you are ready to specify them. A draft saved with missing fields can be finished later on its card page, where **Specify** is also offered.

## Attachments {#attachments}

A card can carry files: screenshots, a design (SVG, PDF), a specification, a log. Use **Attachments, Add files** on the New card form, or the **Attachments** section of an open card, where you can also drag files in. Images show as previews; **Download** saves a file and **Remove** deletes it. The card's owner and the project owner can add and remove files, also while an agent works on the card; every member of the project can look and download. The BA attaches the files of a Jira ticket to the cards it drafts (it says which).

Limits: 20 MB per file, 100 MB and 50 files per card. Images, SVG, PDF, zip, Office files and text files are accepted; programs and scripts are refused. Builders, reviewers, testers and the DevOps engineer get the card's files as read-only copies next to their shift and can look at them (an agent can view an image), so write in the card what each file shows. The card's timeline records who attached or removed a file.

## Editing a card {#editing-a-card}

You can edit a card while it is a draft or queued and unclaimed:

1. Click the card on the board.
2. Click **Edit**.
3. Change what you need: title, requirements, priority, docs needed, workflow fields, or (in expert mode) the completion action.
4. Click **Save**.

You cannot edit a card an agent is working on. Release it first. Every edit is recorded in the card's timeline.

## Moving cards {#moving-cards}

To move a card to a different stage (for example to fix a stuck card):

1. Click the card.
2. Click **Move**.
3. Choose the **Target stage**, give a **Reason** (required) and click **Move card**.

The **More actions** menu (the three dots) also has **Release** (put the card back in the queue so another agent can claim it), **Re-home** (forget its computer and worktree) and **Cancel card** (a reason is required). Only the project owner (Owner and Admins) or the card's creator sees these actions.

If an agent seems stuck, open the card: the live shift shows how long it has run and when it last did anything. **Stop the running command** kills a hung test run or build and lets the agent go on; **Stop shift** ends the shift and either re-queues the card or keeps it with the same agent. A shift that stays silent is also stopped by itself after a while.

**Reopen a finished card.** On a **Done** or **Cancelled** card click **Reopen**, pick the stage (Build by default) and give a reason. The branch and any open pull request are kept, so the next shift continues on them and finalizing again reuses the pull request. Cards that depend on it wait for it again.

**Archive.** Done and cancelled cards leave the board a day after they were finished. Click **Archive** on the board to search them (reference, title, ticket key), filter by status, agent or date, open one or reopen it. **Priority** and **Completion action** can be changed on the card page at any time; a completion action changed during a running finalise applies to the next one.

**Ask DevOps** on the card opens a request to the DevOps engineer with the card attached, for example when a tool is missing or the card's repository has a problem.

## Ask an agent in the thread {#mentions}

Type **@** in a card's comment box to pick an agent, then ask a small question: "@una what is left to test?". The agent answers in the thread (when an Owner or Admin asks, it may also edit or run commands in the card's folder), and the cost is booked to the card. See [Team](/help/agents#mentions) for who may mention which agent and the limits.

## Run a branch {#run-a-branch}

**Run this branch** (card) or **Run branch...** (board) has the computer's DevOps engineer start the project so you can try it; it stops after 30 minutes without use (an open panel keeps it alive, up to the longest run set in **Environments > Test copies**), or when you click **Stop**. A card's test copy stops at the verdict, when the card leaves Test or when the tester's shift ends without one. If a port is still held after a stop, the panel says **Could not stop** and offers **Stop again**. The panel is called **Test copy**. Set the steps up once on the project's **Environments** page, under **Your app**: press **Scan with DevOps** (DevOps reads the project and suggests the steps; you answer its questions and confirm) or **Set up myself** (short forms in plain words). Starts then replay the steps in seconds with no DevOps run; without steps, the first start is worked out by the engineer and saved as a plan. **Restart** and **Update & restart** (fast-forward to the branch head) are on the panel.

## Integration tests {#integration-tests}

With integration tests off (the default) the Test step still runs: the tester checks the branch against the test plan with what it can run in its own copy of the code, without a running app. **Environments > Test copies > Tests and settings** (off until you switch it on) makes the tester also run integration and end-to-end suites against a running copy of each card's branch. The card waits in Test while its computer starts it; the card page lists every suite run (a pass after a failure is marked flaky), and a failed card's copy is kept for the time you set. Switch it off for one card in **Details**. Instead of a copy per card, choose **a deployed target** (opted in under **Environments > ... > Edit > Used for card tests**; production is never tested): the tester then tests what is deployed there, with test accounts you set per computer.

## Checks before review {#checks}

In the same **Tests and settings** dialog, **Checks** lists the repository's lint, format and typecheck commands. The Guildwise app proposes them from what the repository declares; an Owner confirms, edits or removes them. At each handoff of a builder, a tester or a writer, the Guildwise app runs the confirmed checks over the whole repository. The handoff is refused while a check finds a problem in any file (also one the card did not change), or when a check cannot run at all (an error or a timeout). The agent fixes what the refusal lists and hands off again. The refusal is posted on the card. When a check cannot run twice in a row, your desk gets an alert: fix the tool or the command, or remove the check.

The same dialog lists your **unit tests**. At a builder's handoff the Guildwise app runs the unit tests of the files the card changed, and a failing test refuses the handoff. A unit suite that cannot run at handoff (for example one that needs a database) is shown as not run at handoff: it runs at regression.

A few **guard tests** check the whole codebase rather than only the files a card changed: every web page has its video mapping (video-screens), Guildwise app code never pushes outside the private merge repository (private-pushes), server mail goes through the mailer with the right From address (mail-paths-from), and CI keeps its triggers and audit job (ci-audit). The Guildwise app keeps them in one table with the test file, its folder and the paths that trigger it. When a card's change touches those paths, the Guildwise app runs the matching guard at the builder's and the tester's handoff, even when no changed file imports it and even when that folder's unit tests otherwise only run after the merge, and a failure refuses the handoff naming the guard and the failing test. The handoff note lists each guard as run (with its result) or skipped. A builder's video-screens failure is owed by the tester, who maps the page.

Each check and unit suite has its own time limit. Together they get the sum of those limits, up to the **Handoff budget cap (minutes)** in the same dialog (default 20, 8 to 60). The dialog shows the result, for example "Total handoff budget: 20 min (sum 30 min, capped at 20)", and updates it when you change a suite's limit or the cap. A suite still stops at its own limit. When the checks take longer than one `aom handoff` call waits, the agent is told they are still running and runs the same command again; it waits for the same run. Raise the cap above 20 minutes only for large suites: the time comes out of the card's shift.

## Backing off {#backing-off}

When three shifts on the same card end with no report within ten minutes (the agent crashed or timed out), the card shows an amber badge such as "backing off until 14:32 (3 failures)", and a "keeps failing" item lands on your desk. Guildwise HQ waits 1 minute before offering it again; every further failure doubles the wait, up to 1 hour.

Any report from an agent ends the back-off. To fix it:

1. Find what the agent cannot do: maybe a tool is denied, or a required capability is missing.
2. Fix it (**Ask DevOps** on the card can install a missing tool for you).
3. On the card, click **Release back-off** to retry at once.

Moving the card to another stage also clears the back-off.

## Risk tier {#risk-tier}

Risk is computed when the builder hands off. A card is **large** when 200 or more lines changed, when the change touches the project's architectural paths (set in **Project settings > Basics** as architectural globs), or when it is a refactor; otherwise it is small. Small cards need one reviewer's approval, large cards two, and a large change that would be committed and pushed to the working branch waits for your approval on the desk (unless you turned that off in the project's merging settings).

You can override it:

1. Click the card.
2. In **Details**, next to the risk tier, click **Change**.
3. Pick small, large, or (once overridden) back to the one computed from the diff.
4. Give a reason and click **Set risk tier**.

The override shows as a badge on the card and the reason is recorded. Once overridden, the diff no longer changes it.

The planner and the architect can also mark a card **large** before its first build (`aom risk large --reason "..."`), when their reading of the code shows it is a big change, so that a senior builder takes the first build. They only ever raise it; the BA or you lower it with **Change**.

## The project backlog {#backlog}

Each project has a **Backlog** page in the sidebar (and a Board/Backlog tab pair at the top of the board). It holds wanted work that is not in development: nothing on it is worked by an agent until an Owner or Admin sends it to the BA. Every member of the project can read the backlog; only Owners and Admins add, edit, drop and send items.

- **Add:** type a title in "Add to the backlog" and press Enter (or tap **Add**). Open the item later to add a description, a priority (Critical, High, Normal, Low) and tags.
- **Find:** search the title, description and tags, and filter by flagged, agent suggestions, status, priority and tag. The list shows Open items only until you add the Done or Dropped filter. Sort by priority or **Newest**.
- **Flag** an item with the star when you want to look at it soon. **Drop** it to take it off the backlog.
- **Send to BA** turns an item into a card on the board, with its priority and tags carried over. The item becomes Done and links to the card. Tick several items and use **Send N to the BA** to send them together; each becomes its own card, and any that fail stay on the backlog with the reason shown.
- Agents can add follow-ups they discover as **suggestions** (shown with the agent and the card they were working on). They are never put on the board, and the CEO's daily report lists the new ones.
- Through the CEO you can say, for example, "send the flagged ui items to the BA" (`aom ceo backlog send --flagged --tag ui`).
