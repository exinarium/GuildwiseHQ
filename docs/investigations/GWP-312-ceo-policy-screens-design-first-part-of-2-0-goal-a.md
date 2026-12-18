# GWP-312: Ada's policy screens (Settings > Ada), design first

Date: 2026-12-18. Base: `development` at 9b0cf8bd2. Documentation only: no application code, API, schema or test changes.

## 1. The question

What should the 2.0 screens look like where the owner sees and changes what Ada (the CEO agent) may do: per kind of action and desk item whether she decides, recommends or never acts, her limits, and the matters only the owner decides? The answer must describe today's policy model truthfully, mark every new idea as a proposal, cover desktop and phone for every state, and end with open questions for the owner. No build card is written until the owner approves.

This report holds the verified facts and the full design (screens, words, flows, differences, open questions). The deliverable files listed in section 9 are written from it.

## 2. Findings: the policy model today

Source: `packages/shared/src/ceo/policy.ts`, `apps/server/src/ceo/commands.ts`, `apps/server/src/routes/ceo.ts`, `apps/web/src/components/ceo/AuthorityTab.tsx`, `apps/web/src/pages/Ceo.tsx`.

### 2.1 Modes and who decides

- Three modes: `decide`, `recommend`, `never`. The server decides (`evaluatePolicy`), never the prompt.
- Order of checks for one action: hard-never, then unknown action (refused), then the action's mode (`never` refuses, `recommend` recommends), then the desk item's mode, then owner-reserved (recommend unless handed over, or covered by a standing order the owner authorized), then "triggered by outside text" (12 sensitive actions recommend), then confidence below the minimum, then missing evidence, then a limit reached. Only then is the action allowed.
- In the owner's own chat turn a recommendation becomes an inline confirmation in the chat; on a wake it becomes a Desk item.
- The policy is **one per organization** (stored per `orgId`). There is no per-project policy.
- `GET /api/ceo/policy`: Owner and Admins (Admins get `canEdit: false`). Members have no CEO page.
- `PUT /api/ceo/policy` and `POST /api/ceo/policy/reset`: **Owner only** (`requireOwner`, 403 "only the organization Owner can do this"). Every save is a whole policy, validated, and becomes a new version (`version = stored + 1`).
- Handing an owner-reserved matter to Ada needs `confirmDelegation: true`, else 409 `delegation_unconfirmed`. Taking one back needs nothing.
- **No conflict check**: the client's version is ignored; the last save wins silently.
- **Reset** = save `DEFAULT_CEO_POLICY` with note "reset to defaults", without `confirmDelegation`. Because the defaults hand "working branch" to Ada, a reset is **refused** (409 `delegation_unconfirmed`) when the owner had taken working branch back. This is a bug in today's code (raised separately as a backlog suggestion; not fixed here).
- No extra confirmation ("Confirm it's you" step-up exists in `apps/server/src/auth/step-up.ts`) is asked for any policy change today, on any device.

### 2.2 Actions (37, provisional until GWP-311's list lands)

GWP-311 (the reviewed list of Ada's abilities) has not landed (it is in investigation, waiting for GWP-306). The overview therefore uses today's `ACTION_CLASSES`; the design treats the list as data so new actions appear as new rows. Plain labels below are the proposed screen words (today's labels in `CLASS_LABEL` are close but use internal words such as "BA", "E2E", "PR", "allow list").

| Group | Plain label (proposed) | Default | Internal (never on screen) |
| --- | --- | --- | --- |
| Desk | Answer questions from the team | Decide | desk.answer_question |
| Desk | Sort new alerts | Decide | desk.triage |
| Desk | Clear notices that are already solved | Decide | desk.resolve_notice |
| Cards | Restart a waiting card | Decide | card.release |
| Cards | End a card's pause after repeated failures | Decide | card.release_backoff |
| Cards | Give a card to another team member | Decide | card.reassign |
| Cards | Move a card to another step | Decide | card.move |
| Cards | Use a stronger AI model for one card | Decide | card.raise_model |
| Cards | Send a failed test back to the tester | Decide | card.send_to_tester |
| Cards | Change a card's priority | Decide | card.reprioritise |
| Cards | Cancel a card | Recommend | card.cancel |
| Cards | Ask the analyst to draft new cards | Decide | card.create_via_ba |
| Cards | Have the analyst finish a draft card | Decide | card.specify |
| Cards | Keep the project backlog (add, edit, flag, drop) | Decide | backlog.manage |
| Cards | Ask you to allow an unusually large change | Decide | pr.request_size_exception |
| Cards | Stop work that is running | Decide | shift.stop |
| Team | Pause a team member | Decide | agent.pause |
| Team | Resume a team member | Decide | agent.resume |
| Team | Change a team member's AI model | Decide | agent.change_model |
| Team | Promote or demote a team member | Decide | agent.change_seniority |
| Team | Change which projects a team member works on | Decide | agent.allow_list |
| Team | Move a team member to another computer | Recommend | agent.move_workstation |
| Team | Hire a team member | Decide | agent.hire |
| Team | Bench a team member | Decide | agent.bench |
| Team | Let a team member go | Recommend | agent.retire |
| Team | Add or remove team members in one role | Decide | agent.scale |
| Team | Follow a staffing recommendation | Decide | hr.apply_recommendation |
| Computers and releases | Ask DevOps for something safe | Decide | devops.request |
| Computers and releases | Approve what DevOps wants to do | Recommend | devops.approve |
| Computers and releases | Release through your approved release steps | Decide | deploy.run |
| Computers and releases | Carry out a standing order you approved | Decide | order.invoke |
| Rules and memory | Suggest a standing order | Decide | standing_order.propose |
| Rules and memory | Turn on a standing order | Recommend | standing_order.activate |
| Rules and memory | Retire a standing order or decision | Recommend | standing_order.retire |
| Rules and memory | Remember a rule you gave | Decide | memory.write |
| Messages | Message a team member | Decide | message.agent |
| Messages | Tell you about something | Decide | notify.owner |

Defaults: 31 decide, 6 recommend, 0 never. Today's notes to keep (plain): Cancel a card: "Cancelling more than 3 cards at once is always yours." Let a team member go: "Ada benches first, then asks you." Approve what DevOps wants to do: "DevOps work that deletes or changes live systems is listed under Only you decide." Remember a rule you gave: "Only things you said or decided."

### 2.3 Desk items (28 lines, most specific line wins)

| Kind | Plain label (proposed) | Default | Only-you matter it belongs to | Internal |
| --- | --- | --- | --- | --- |
| Questions | Any other question from the team | Decide | | question:* |
| Questions | A question the team asked before | Decide | | question:repeat_question |
| Questions | A card going round in circles | Decide | | question:repeat_loop |
| Questions | A card that used up its attempts | Decide | | question:stop_loss |
| Questions | A tester failing the same card again | Decide | | question:tester_loop |
| Questions | A manual check | Recommend | Manual checks | question:manual_qa |
| Questions | A ticket not linked to a project | Recommend | | question:unmapped_ticket |
| Approvals | Any other approval | Recommend | | approval:* |
| Approvals | A release to approve | Recommend | Releases | approval:ship_release |
| Alerts | Any other alert | Decide | | alert:* |
| Alerts | A card paused after repeated failures | Decide | | alert:loop_backoff |
| Alerts | A card parked after going round in circles | Decide | | alert:loop_parked |
| Alerts | A manual check is waiting | Recommend | Manual checks | alert:manual_qa |
| Alerts | An update to post outside | Recommend | Posting outside | alert:outbound |
| Alerts | A large merge | Recommend | Finishing work | alert:large_merge |
| Alerts | Work paused by a budget | Recommend | Budgets | alert:budget_paused |
| Alerts | Two versions of the same knowledge | Recommend | Knowledge conflicts | alert:vault_conflict |
| Alerts | A new repository to create | Recommend | New repositories | alert:repo_create |
| Alerts | A standing order to approve | Recommend | | alert:standing_order |
| Alerts | Ada's own recommendation | Recommend | | alert:ceo_recommendation |
| Alerts | Release steps waiting for your approval | Recommend | | alert:recipe_approval |
| Alerts | A release waiting in the queue | Recommend | | alert:deploy_release |
| Escalations | Any other escalation | Recommend | | escalation:* |
| Escalations | A card parked after going round in circles | Decide | | escalation:loop_parked |
| Escalations | A question the team asked before | Decide | | escalation:repeat_question |
| Escalations | A card that used up its attempts | Decide | | escalation:stop_loss |
| Escalations | A card paused after repeated failures | Decide | | escalation:loop_backoff |
| Escalations | A card going round in circles | Decide | | escalation:repeat_loop |

The "only-you" column comes from `reservedKeyOfDesk` (it matches by sub-kind for any kind; a DevOps approval maps to "DevOps work on live systems", and requirement gaps, failed finishes, working-branch questions and failed releases map too even though they have no line of their own). Today the screen shows these lines as "alert: Merge approval", "Any question", or title-cased internal names ("Loop parked").

### 2.4 Never Ada's (hard never, 12)

Ada has no action for these whatever the policy says; a request is refused and she tells the owner where to do it. Reason today, in the server's words: "it changes who can act, what is spent or what is secret". There are no screen labels in code; proposed words:

| Plain label (proposed) | Plain reason (proposed) | Internal |
| --- | --- | --- |
| Change what Ada may do | Ada never widens her own power. | ceo.policy |
| Change Ada's own settings | Ada never changes her own setup. | ceo.settings |
| Invite or remove people, change their roles | It changes who can act. | org.members |
| Change sign-in and security settings | It changes who can act. | org.security |
| Billing and payment | It spends money. | billing |
| See or change secrets, keys and sign-ins | It is secret. | secrets |
| Give a team member more access | It changes what the team can reach. | agent.widen_permissions |
| Connect a team member to a new outside service | It changes what the team can reach. | mcp.grant |
| Delete a project | It cannot be undone. | project.delete |
| Remove a computer's DevOps team member | Every computer needs one. | devops.fire |
| Raise a budget | It spends money. | budget.raise |
| Let work continue past a budget | It spends money. | budget.override |

Today these are **not shown at all**: the Authority tab filters `ACTION_CLASSES` by `isHardNever`, but none of the 37 action names is in the hard-never list, so the filter removes nothing and the 12 never appear.

### 2.5 Only you decide (owner-reserved, 14)

Always a recommendation unless the owner hands it to Ada (with a confirmation that names the risk). All 14 can be handed over today; "working branch" is handed over by default. Reasons are new copy (proposal).

| Plain label (proposed) | Plain reason (proposed) | Default | Wired to something Ada does today? | Internal |
| --- | --- | --- | --- | --- |
| What happens when a card is finished | It decides what reaches your main code. | You | No | completion_action |
| Manual checks: pass, skip or send back | You asked to check these yourself. | You | Yes (manual check items) | manual_qa |
| Finishing work: large merges and pull requests | It changes your main code. | You | Yes (large merge, requirement gap, failed finish) | finalize_merge |
| Posting to outside systems (tickets, comments) | It reaches people outside your organization. | You | Yes (outbound items) | outbound |
| Releases to your live site | Your customers see it at once. | You | No | production_deploy |
| DevOps work that deletes or changes live systems | It may not be undoable. | You | Yes (DevOps approvals) | devops_destructive |
| Budgets when work is paused | It is about money. | You | Yes (budget paused items) | budget_paused |
| New roles and ways of working | It changes how the team works. | You | Yes (role or workflow items) | definition_approval |
| Taste rules | They speak for your taste. | You | No | taste_rules |
| Two versions of the same knowledge | It decides which knowledge is true. | You | Yes (knowledge conflict items) | vault_conflict |
| Creating repositories | It adds a place for your code on your account. | You | Yes (create repository items) | repo_create |
| Cancelling more than 3 cards at once | It stops a lot of work at once. | You | Yes (a cancel after Ada already cancelled 3 cards on her own in the last hour) | mass_cancel |
| Which branch a repository works on | Routine; each decision still shows on your Desk. | **Ada** | Yes (working-branch questions) | working_branch |
| Approving a release (version, change list, tag, release page) | It is public. | You | Yes (release items, failed releases) | release_publish |

Three of the 14 (finished-card action, live-site releases, taste rules) are not tied to any action or Desk item in code today: handing them over changes nothing. "Budgets when work is paused" can be handed over, but raising or overriding a budget is hard-never, so Ada can only handle such an item in other ways (wait, pause, ask). Both are listed as differences and in the open questions.

A standing order the owner authorized may cover some of these matters for that order only (`PolicyOrigin.covers`); the screen mentions this in one line.

### 2.6 Limits (8) and minimum confidence

| Plain label (proposed) | Today's label | Range | Default | What happens when reached (code) |
| --- | --- | --- | --- | --- |
| Hires a day | Hires per day | 0 to 20 | 2 | The hire becomes a recommendation on your Desk |
| Team members in one role on one project | Agents per role per project | 1 to 20 | 3 | Same |
| Team members Ada hired working at once | Active agents the CEO may have hired | 0 to 50 | 6 | Same |
| Actions an hour | Actions per hour | 1 to 500 | 30 | Recommendation (counts actions you asked for in chat too) |
| Messages on one card a day | Messages per agent per day | 0 to 50 | 5 | Recommendation (code counts messages per card, not per agent) |
| Actions on the same thing a day | Actions per subject per day | 1 to 200 | 3 | Recommendation (actions you ask for in your own chat message do not count) |
| Times Ada starts work an hour | Wakes per hour | 1 to 60 | 12 | Ada waits until the next free slot; nothing is lost |
| Spending room for hires and bigger models | Budget headroom for hires (0.1 to 1) | 10% to 100% (stored 0.1 to 1, step 5%) | 90% | Hire or bigger model becomes a recommendation |
| How sure Ada must be to decide | Minimum confidence to decide | 0% to 100% (stored 0 to 1, step 5%) | 75% | Below it she recommends instead |

The card text says nine limit fields: the code has eight limits plus the minimum confidence, all in one panel today. Whole numbers only, except the two shares. The refusal text today says: `"Hires per day" is 2 (2 used today); the owner can change it in CEO settings > Authority`.

### 2.7 Current CEO page (`/org/ceo`) tabs

Nine tabs, not the five the card names: Overview, Authority, Reporting & alerts, Persona & instructions, Memory, Tasks (Owner only), Topics, Activity log, Workstations. Members get "The CEO page is for Owners and Admins". Before Ada exists only Overview shows. The Authority tab holds four panels: "What the CEO may do" (37 rows, Decide/Recommend/Never radios), "Owner-reserved matters" (14, Delegate.../Take back), "Items on the desk" (28 lines) and "Confidence and limits", with one page-level Save, "Reset to defaults" and "Policy version N".

### 2.8 2.0 design set

- GW2-01 section 4: the product word is **Ada**; "CEO agent" is the technical name. Section 5.9 G6: saying no never needs a passkey; saying yes to anything that changes main code, a live site or what the team can reach does.
- GW2-02 Settings: Overview, Computers, AI accounts, Code hosting, Tools, Phones and watches, Organization. **No CEO or Ada entry.** Phone: tab bar Home, Projects, Ada, Desk, Team; Settings reached from Home.
- GW2-01 section 6 and GW2-03 section 5: the round-1 "Authority matrix" board (business agents' money limits) is carried unchanged and is a different thing from this policy.
- GW2-05: cards, option rows (`.opt`) for single choice with an explanation, chips for state, callouts, modal centered on computer and bottom sheet on phone, empty state "icon, one line, one sentence, one button", one primary button per view.

### 2.9 Where the design documents and code disagree

1. ceo-agent.md 3.2 lists project settings, members and invitations, vault and integration secrets, and changing its own policy or settings as **owner-reserved (delegable)**; code makes members, secrets, Ada's policy and settings **hard-never**, and has no action at all for project settings.
2. ceo-agent.md 3.2 says a delegation has an expiry date; code has none.
3. ceo-agent-v3 3.1 makes the card completion action `never` and locked; code makes it owner-reserved and delegable (and not wired).
4. ceo-agent-v3 8 has a **Budget** tab; it was never built. The only budget control in the policy is the spending-room limit.
5. ceo-agent-v3 8 offers a starting preset (Cautious or Standard) when Ada is appointed; not built.
6. ceo-agent-v3 3.2 caps (fires per day, pauses per day, answers per hour, new monthly cost %) differ from the code's eight limits.
7. ceo-agent-v3 3.2 asks a typed confirmation for a delegation and shows it in the daily report for 7 days; code asks a click.

## 3. Options compared

### 3.1 Where the screens live

| Option | For | Against |
| --- | --- | --- |
| A. Settings > Ada (new Settings entry with three parts) | Matches the card ("Settings > CEO > Policy") and the server's own refusal text ("Settings, CEO, Policy"); 2.0 uses "Ada" as the product word; settings live with settings | GW2-02 has no such entry; the other CEO tabs stay on the CEO page until decided |
| B. Keep the Authority tab on the CEO page, restyled | No navigation change | Against 2.0 Settings map and the card |
| C. A section on the 2.0 Ada page (`/ada`) | Close to the chat | `/ada` is the chat; phone has no room |

**Recommendation: A**, labelled "Ada" (open question 5 if the owner prefers "CEO").

### 3.2 How a change is saved

| Option | For | Against |
| --- | --- | --- |
| A. Page draft and one Save (today) | No API change | Easy to lose; unclear what changed; poor on phone |
| B. Each change saved on its own, with Undo | Clear on phone; matches the 2.0 Desk "undo for 30 seconds" pattern | One version per change (fine: versions are cheap events) |

**Recommendation: B** for modes and hand-overs; Limits keep one Save for the panel (several numbers are often changed together).

### 3.3 Conflict (someone saved first)

Today the last save wins silently. Proposal: the screen sends the version it was loaded with; the server refuses with a conflict when the stored version moved; the screen shows what changed and offers "Show the latest" or "Apply my change again". Needs a small API change (marked as proposal; build card 2).

### 3.4 Mockup format

| Option | For | Against |
| --- | --- | --- |
| A. One self-contained static HTML board page (inline CSS from GW2-05 tokens, no script, no outside requests), every frame drawn side by side with its board name | Text is searchable and reviewable in a diff; opens offline from the vault; no browser needed to produce it | No PNGs |
| B. PNG boards | Matches GW2-boards PDFs | Needs a headless browser, which this machine does not have (ledger: Playwright Chromium missing) |

**Recommendation: A.** PNG export can be added later from the same page.

## 4. The design

### 4.1 Navigation

- **Desktop:** Settings sub-navigation becomes: Overview, Computers, AI accounts, Code hosting, Tools, Phones and watches, **Ada**, Organization. Route proposal `/settings/ada` with three parts as tabs: **What Ada may do** (`/settings/ada`), **Limits** (`/settings/ada/limits`), **Only you decide** (`/settings/ada/yours`). The Ada chat page (`/ada`) gets a small link "What Ada may do" to the same screen.
- **Phone:** Home > Settings > Ada shows three rows (What Ada may do, Limits, Only you decide), each opens its own screen with a back arrow. Phone tab "Ada" (chat) gets the same link in its header menu.
- The Desk item "Ada decided" and every limit message link straight to the right row ("Change this in Settings > Ada").

### 4.2 Current CEO tabs: kept, replaced or removed

| Tab today | In this design | Note |
| --- | --- | --- |
| Overview | Kept on the CEO page | Its 2.0 home is outside this card |
| Authority | **Replaced** by Settings > Ada (What Ada may do, Limits, Only you decide); removed from the CEO page, with a redirect | Desk items fold into What Ada may do |
| Reporting & alerts | Kept | Candidate for Settings > Ada later (open question 1) |
| Persona & instructions | Kept | Same |
| Memory | Kept | |
| Tasks (Owner only) | Kept | |
| Topics | Kept | |
| Activity log | Kept; Settings > Ada links to it ("See what Ada did") | |
| Workstations | Kept | 2.0 moves computers to Settings > Computers (separate work) |
| Budget (ceo-agent-v3 only) | Not built, not added | Spending room is under Limits |

### 4.3 Screens and states (board list)

Every board is drawn twice: computer 1360 px (`ada-NN`) and phone 390 px (`p-ada-NN`). Sample data as GW2-02: organization "Pawsome Studio", owner Sam Okafor; Admin "Jonas Meyer"; Member "Lea Park".

| Board | Screen | State |
| --- | --- | --- |
| ada-01 | What Ada may do | Starting settings (defaults) |
| ada-02 | What Ada may do | Some changes, one matter handed to Ada |
| ada-03 | What Ada may do | Loading |
| ada-04 | Change one action | Choose (sheet) |
| ada-05 | Change one action | Confirm (only when Ada gets more freedom) |
| ada-06 | What Ada may do | Saved, with Undo |
| ada-07 | What Ada may do | Conflict (changed elsewhere) |
| ada-08 | What Ada may do | Could not save (error) |
| ada-09 | Never Ada's | Locked list, one reason open |
| ada-10 | Limits | Normal |
| ada-11 | Limits | Invalid value |
| ada-12 | Limits | "When a limit is reached" example, with the Desk item it makes |
| ada-13 | Only you decide | List |
| ada-14 | Only you decide | Hand to Ada: confirm with risk (plus optional passkey frame, open question 4) |
| ada-15 | Only you decide | Taken back, saved with Undo |
| ada-16 | Reset to defaults | Confirm, listing what goes back |
| ada-17 | Any part | Read-only (Admin) |
| ada-18 | Ada settings | No access (Member) |
| ada-19 | Any part | Ada not set up yet (empty) |

### 4.4 Words on each screen (use as written)

**Page header (all parts)**
- Title: "Ada"
- Sub: "What Ada does on her own, what she asks you first, and her limits."
- Tabs: "What Ada may do" · "Limits" · "Only you decide"

**ada-01 / ada-02 What Ada may do**
- Summary line: "Ada decides 31 kinds of action on her own and asks you first for 6. 12 things are never hers."
- Defaults callout (ada-01 only, info): "These are the starting settings. Change any line; you can go back to them at any time."
- Filter chips: "All" · "Decides" · "Recommends" · "Never" · "Changed by you"
- Section "Actions", grouped: Desk, Cards, Team, Computers and releases, Rules and memory, Messages. Each row: plain label, mode chip ("Decides" green-brand, "Recommends" info, "Never" neutral), "Changed" chip when it differs from the start, chevron. Notes under the four rows listed in 2.2.
- Section "Items on your Desk", grouped Questions, Approvals, Alerts, Escalations; help line: "When an item could match two lines, the more exact one counts." Rows covered by an only-you matter that is not handed over show the chip "Only you" and the line "You decide this kind. Change it under Only you decide."
- Section "Never Ada's" (collapsed on phone): lock icon per row, label, chip "Never", reason on tap (ada-09). Section help: "Only you can do these, in Guildwise. Ada tells you where."
- Footer: "See what Ada did" (link to Activity) · "Last changed by Sam Okafor, today 14:02" (proposal; today only the version number exists) · "Reset to defaults..." (ghost danger button).
- Help line at the bottom: "Even set to Decide, Ada asks you first when she is not sure enough, when outside text started it, when she has no rule or past decision to point to, or when a limit is reached."
- In ada-02: "Cancel a card" Decides + Changed; "Hire a team member" Recommends + Changed; summary "Ada decides 31 kinds of action on her own and asks you first for 6" recomputed; "Only you decide" tab shows a badge "1 handed to Ada".

**ada-03 Loading**: skeleton rows, line "Loading what Ada may do".

**ada-04 Change one action (modal on computer, bottom sheet on phone)**
- Title: the row label, for example "Cancel a card"
- Option rows:
  - "Decide": "Ada does it without asking. You see it on your Desk under Ada decided and can undo it."
  - "Recommend": "Ada tells you what she would do and why. Nothing happens until you say yes." with "(starting setting)" where true
  - "Never": "Ada does not do this and does not suggest it."
- Buttons: "Save" (primary, disabled until the choice changes) · "Cancel"

**ada-05 Confirm (only when the change gives Ada more freedom: Never or Recommend to Decide, Never to Recommend)**
- Title: "Let Ada cancel cards on her own?"
- Body: "From now on Ada cancels a card when she judges it right, without asking you. You see each one on your Desk and can undo it. Cancelling more than 3 cards at once stays yours."
- Buttons: "Let Ada decide" (primary) · "Back"

**ada-06 Saved**: toast "Saved. Ada now decides: Cancel a card." with "Undo" (30 seconds). Row shows the new chip and "Changed". Taking freedom away saves straight from ada-04 with toast "Saved. Ada now asks you first: Hire a team member." and Undo.

**ada-07 Conflict**: warning callout "This changed while you were looking. Sam Okafor changed "Hire a team member" to Recommend on the phone at 14:02. Your change was not saved." Buttons: "Show the latest" (primary) · "Apply my change again".

**ada-08 Could not save**: danger callout "Not saved. Guildwise could not be reached. Nothing changed." Button "Try again". Second variant for a refused save: "Not saved. Only the owner can change what Ada may do."

**ada-09 Never Ada's**: row expanded: "Delete a project. Never Ada's: it cannot be undone. Only you can do this, in the project's settings." Footer line: "Ada never gets these, whatever is set above."

**ada-10 Limits**
- Intro: "Ada stops and asks you when she reaches one of these. Nothing is lost: what she wanted to do waits on your Desk."
- One field per limit (section 2.6 labels), each with: the value (number field on computer, minus/plus stepper on phone), "Allowed: 0 to 20 · Starting setting: 2", one line what it counts:
  - Hires a day: "Team members Ada may hire on her own in one day."
  - Team members in one role on one project: "Ada does not hire past this for one role on one project."
  - Team members Ada hired working at once: "Hires Ada made that are still working."
  - Actions an hour: "Everything Ada does in one hour, including what you ask in chat."
  - Messages on one card a day: "Messages Ada posts on one card's thread in a day."
  - Actions on the same thing a day: "For example the same card, team member, project or Desk item. What you ask in your own chat message does not count."
  - Times Ada starts work an hour: "When reached, Ada waits for the next free slot. Nothing is lost."
  - Spending room for hires and bigger models: shown as "90%": "Ada hires or moves to a bigger model only while this month's expected spend stays under this share of the budget."
  - How sure Ada must be to decide: "75%": "Below this, Ada recommends instead of deciding."
- Buttons: "Save limits" (primary, disabled while unchanged or invalid) · "Back to starting limits" (ghost).

**ada-11 Invalid value**: field red, message under it: "Hires a day must be a whole number from 0 to 20." Shares: "Spending room must be from 10% to 100%." Empty field: "Enter a number from 0 to 20." Save disabled; banner none (the field says it).

**ada-12 When a limit is reached (example)**: panel "What happens when a limit is reached": "Ada already hired 2 team members today. The tester she wants for Pawsome Booking waits for you instead:" then a drawn Desk item: title "Hire a tester for Pawsome Booking?", level "Routine", Ada's recommendation "Hire one tester: 6 cards wait for testing.", reason line "Ada reached a limit: Hires a day is 2, and 2 were used today. Change it in Settings > Ada > Limits.", buttons "Hire" · "Not now". Second short example: "Times Ada starts work an hour is 12: the 13th start waits until 15:05."

**ada-13 Only you decide**
- Intro: "Ada always asks you about these. You can hand one to her; she then decides it like any other action."
- Rows (section 2.5): label, reason line, chip "You decide" or "Ada decides" (warning colour), button "Hand to Ada..." or "Take back". Working branch shows "Ada decides · starting setting".
- Line for the three not wired today (proposal to hide or mark, open question 3): "Ada has nothing to decide here yet."
- Foot line: "A standing order you approve can also cover one of these, for that order only."

**ada-14 Hand to Ada (confirm)**
- Title: "Hand this to Ada?"
- Body: the label in bold, then "Ada will decide this without asking you, within her limits and how sure she must be. A wrong decision here can cost money, reach people outside your organization, or be impossible to undo. You can take it back at any time, but not what was already done."
- Buttons: "Hand to Ada" (primary) · "Cancel"
- Optional frame (only if open question 4 is answered yes): passkey sheet as GW2 w-07/p-04: "Confirm with your passkey. Handing a decision to Ada needs your passkey." Buttons "Use passkey" · "Cancel".

**ada-15 Taken back**: toast "Taken back. You decide: Posting to outside systems." with "Undo". No confirmation: taking back never asks (GW2 G6, saying no never needs a passkey).

**ada-16 Reset to defaults**
- Title: "Go back to the starting settings?"
- Body: "These go back:" then the list of what differs, for example "Cancel a card: Decides, back to Recommends", "Hand-over taken back: Posting to outside systems", "Handed to Ada again: Which branch a repository works on", "Hires a day: 5, back to 2". Line: "Ada's past decisions stay as they are."
- Buttons: "Go back to the starting settings" (danger) · "Cancel"
- Nothing differs: the button is disabled with "You are on the starting settings."

**ada-17 Read-only (Admin)**: info callout "Only the owner can change what Ada may do. You can read it here." All chips shown; no chevrons, buttons or steppers; values as text.

**ada-18 No access (Member)**: empty state: icon, "Ada's settings are for owners and admins", "Ask Sam Okafor if something Ada does needs to change.", button "Back to Settings".

**ada-19 Ada not set up**: empty state: "Ada is being set up", "Her starting settings appear here when she is ready.", button "Back to Settings".

### 4.5 Flows (each drawn as numbered frames on the board page)

- **(a) Owner reviews what Ada may do:** 1 Home > Settings (phone: Home > Settings) · 2 Ada (ada-01) · 3 filter "Recommends" · 4 open "Let a team member go" to read the options, Cancel · 5 open "Never Ada's", tap "Delete a project" (ada-09) · 6 tab Only you decide (ada-13) · 7 tab Limits (ada-10).
- **(b) Owner hands one action to Ada:** 1 ada-01 · 2 tap "Cancel a card" (ada-04) · 3 choose Decide, Save · 4 confirm (ada-05) "Let Ada decide" · 5 saved (ada-06). Variant b2, an only-you matter: ada-13 · "Hand to Ada..." on "Posting to outside systems" · ada-14 (passkey frame if Q4 yes) · saved, row shows "Ada decides". Variant b3, conflict: at step 4 the save meets a newer version · ada-07 · "Show the latest" · row shows Sam's phone change; Sam applies again.
- **(c) Owner takes an action back:** 1 ada-02 · 2 tap "Hire a team member" (Decides) · 3 choose Recommend, Save (no confirm) · 4 toast with Undo. Variant c2: ada-13 · "Take back" · ada-15.
- **(d) Owner changes a limit, including an invalid value:** 1 Limits (ada-10) · 2 type 25 in Hires a day · 3 ada-11 message, Save disabled · 4 type 5 · 5 Save limits · 6 toast "Limits saved." with Undo. Afterwards (ada-12) a later hire past 5 arrives on the Desk.
- **(e) Owner resets to defaults:** 1 ada-02 · 2 "Reset to defaults..." · 3 ada-16 with the list · 4 confirm · 5 ada-01 with toast "Back to the starting settings." (no Undo; the history keeps the old version).
- **(f) A non-owner opens the screen:** Admin Jonas: Settings > Ada · ada-17 read-only on all three parts. Member Lea: Settings shows no Ada entry; a direct link opens ada-18.

### 4.6 Glossary (on the page as "What do these words mean?" and in the document)

- **Decide:** Ada does it on her own. You see it afterwards on your Desk and can undo most of it.
- **Recommend:** Ada says what she would do and why. Nothing happens until you say yes.
- **Never:** Ada does not do it or suggest it. You can change this, except for Never Ada's.
- **Never Ada's:** things only you can do, whatever is set. Ada tells you where to do them.
- **Only you decide:** matters Ada always asks you about, unless you hand one to her.
- **Hand to Ada / Take back:** let Ada decide an only-you matter, or make it yours again.
- **Limit:** how much Ada may do on her own in a day or an hour. When she reaches it, she asks you instead.
- **How sure Ada must be:** below this she recommends instead of deciding.
- **Starting settings:** what Ada may do before you change anything.
- **Standing order:** a rule you approved that Ada and the team follow until you retire it.

### 4.7 Every difference from today (to list in the document)

1. Place: Authority tab on `/org/ceo` becomes Settings > Ada; the tab is removed with a redirect.
2. Never Ada's (12) are shown, locked, with reasons; today they are not shown.
3. Each change saves on its own with Undo; today one page draft and one Save.
4. Loosening asks a confirmation; tightening never does. Today only hand-overs confirm.
5. Conflict is detected and shown; today the last save wins silently (needs an expected-version check in the API).
6. Reset lists what goes back and counts as the confirmation for handing working branch back to Ada; today the dialog is generic and the reset is refused when working branch was taken back (bug).
7. Desk lines use plain labels; today they show "alert: ...", "Any question" and internal names.
8. Desk lines that belong to an only-you matter show "Only you" and cannot be set to Decide while not handed over; today they can be set to Decide with no effect.
9. Spending room and confidence shown as percentages; today spending room shows as a decimal with "(0.1 to 1)" in the label.
10. Invalid value shows a full sentence; today only "0 to 20".
11. Limit and never refusal texts point to "Settings > Ada" (today "CEO settings > Authority" and "Settings, CEO, Policy").
12. "Messages on one card a day" names what the code counts; today "Messages per agent per day".
13. "Last changed by ..., when" replaces "Policy version N" (needs who and when in the policy response; proposal).
14. Optional passkey for handing over and loosening (open question 4); today none.
15. Plain labels for all 37 actions and 14 only-you matters, and reasons for each only-you matter (new copy).
16. Three only-you matters have nothing wired; "Budgets when work is paused" handed over cannot raise a budget (hard-never). Shown as noted in 4.4.
17. The design documents' differences in 2.9 (members, secrets and own settings are never, not delegable; no expiry; completion action delegable; no Budget tab; no starting preset; other limit set; click, not typed, confirmation).

## 5. Open questions for the owner (copy into the document, numbered)

1. **Which CEO page tabs move or disappear?** a) Only Authority moves to Settings > Ada, the rest stay (recommended for 2.0); b) Authority, Reporting & alerts and Persona & instructions all move to Settings > Ada, the CEO page keeps Overview, Memory, Tasks, Topics, Activity; c) the CEO page goes and everything moves. Recommend **a**, then b in a later round.
2. **May any only-you matter be handed to Ada?** a) All 14, as today (recommended, with the confirmation and passkey of Q4); b) none, the hand-over goes; c) all except live-site releases, DevOps work on live systems, budgets and releases. Recommend **a**: the confirmation names the risk, and today's default already hands working branch over.
3. **The three only-you matters that do nothing today** (finished-card action, live-site releases, taste rules) and the budget one: a) show them with "Ada has nothing to decide here yet" (recommended); b) hide them until wired; c) wire them (separate build work). Recommend **a**.
4. **Extra confirmation for giving Ada more freedom?** a) none (today); b) passkey on phone only; c) passkey (or "Confirm it's you" where no passkey exists) on every device, for handing over an only-you matter and for moving any action to Decide; taking back never asks (recommended, follows 2.0 rule G6); d) passkey only for hand-overs. Recommend **c**.
5. **Name in Settings:** a) "Ada" (recommended, the 2.0 product word); b) "CEO"; c) the name the owner gave Ada.
6. **Per project or organization-wide?** a) one policy for the organization, as today (recommended for 2.0); b) organization policy plus per-project overrides for Desk items only; c) a full policy per project. Recommend **a**; revisit with b when an owner runs projects with different risk.
7. **Save each change or one Save?** a) each change saves with 30 seconds Undo; Limits keep one Save (recommended); b) one Save for the page as today.
8. **Should a hand-over expire?** a) no, as today (recommended), shown as "Handed to Ada on 18 Dec"; b) after 30 days; c) the owner picks a date.
9. **Show the change history?** a) "Last changed by, when" line and a link to Activity (recommended); b) a full list of policy versions with what changed; c) nothing.
10. **A starting preset (Cautious or Standard) when Ada is set up?** a) no, keep one set of starting settings (recommended); b) add the choice to the 2.0 setup.

## 6. Build cards to write after approval (outline only, none created)

1. Settings > Ada screens (web): three parts, all states, phone and desktop, plain labels in shared label tables; remove the Authority tab with a redirect.
2. Policy save with expected version (server and shared): conflict response with who and when; response carries last changed by and when.
3. Reset fix: reset counts as the confirmation for the working-branch hand-over.
4. Refusal texts point to Settings > Ada (server).
5. Passkey or "Confirm it's you" for loosening changes (only if Q4 is b, c or d).
6. Follow-ups by answer: wire or hide the three idle only-you matters (Q3); move further tabs (Q1).

## 7. Risks

- GWP-311 may add, rename or split actions: the overview is data-driven and the document marks the list provisional.
- Plain labels must stay in one shared table, or the screen and the refusal texts drift (they share `CEO_LIMIT_FIELDS` today for that reason).
- The vault copy needs the owner: no shift can write the vault (GWP-232 precedent).

## 8. Acceptance criteria mapped to the design

| Criterion | Where |
| --- | --- |
| Document in docs/design/v2, vault copy, START-HERE link | Section 9 deliverables |
| Desktop and phone mockups for every screen and state | 4.3 board list, drawn twice in the board page |
| Overview with every action and desk item, hard-never locked with reason | 2.2, 2.3, 2.4, ada-01, ada-09 |
| Only-you matters apart, each with a reason | 2.5, ada-13 |
| Limits with range, limit-reached example, invalid message | 2.6, ada-10 to ada-12 |
| Flows a to f | 4.5 |
| Plain words, glossary | 4.4, 4.6; internal names appear only in the document's reference tables, never on a board |
| Tab mapping and every difference | 4.2, 4.7, 2.9 |
| Numbered open questions, the four topics | Section 5 (Q1 tabs, Q2 hand-over, Q6 per project, Q4 passkey) |
| No build card, no code | Section 6 is an outline; diff only under docs/ |

## 9. Deliverables (what gets written)

1. `docs/design/v2/GW2-06-ADA-POLICY-SCREENS.md`: front matter like the other GW2 files but without `document_id`/`approved_at` (`title: "GW2-06-ADA-POLICY-SCREENS"`, `kind: file`, `status: draft`, `version: 1`, `tags: ["gw2"]`). Sections: purpose and status ("design only, awaiting the owner"); navigation (4.1); tab mapping (4.2); the model in plain words with the four reference tables (2.2 to 2.6; the internal column may stay in these reference tables for builders, clearly marked "not on screen"); board list with the words for each board (4.3, 4.4); flows (4.5); glossary (4.6); differences (4.7 and 2.9); open questions (5); build cards after approval (6).
2. `docs/design/v2/GW2-06-ada-policy-boards.html`: one self-contained page, inline CSS using the GW2-05 colour tokens and component look (copy the needed rules from `src/app.css` in GW2-prototype-source.zip), no script, no web fonts or outside requests. Sections: "Computer" frames 1360 px wide and "Phone" frames 390 px wide (scaled down on the page with CSS is fine), each frame titled with its board name; then the flows a to f as rows of small numbered frames. Every text on a frame is the plain words from 4.4; no internal names anywhere on the page.
3. One line in `docs/design/v2/GW2-00-START-HERE.md` table: "| GW2-06-ADA-POLICY-SCREENS | Settings > Ada: what Ada may do, her limits and what only you decide. Design for review, with open questions. Boards in GW2-06-ada-policy-boards.html. |"
4. Vault: no shift can write the project vault. After the files are committed, ask the owner (non-blocking question) to upload both files to GWP Documents with tag `gw2` so they reach `projects/gwp/docs/`, as was done for GWP-232.
