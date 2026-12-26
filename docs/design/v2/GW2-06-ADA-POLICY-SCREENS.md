---
title: "GW2-06-ADA-POLICY-SCREENS"
kind: file
status: draft
version: 1
tags: ["gw2"]
---
# Settings > Ada: what Ada may do, her limits, and what only you decide

Date: 2026-12-18. Status: **design only, awaiting the owner.** No build card exists and none is proposed as ready. Boards: `GW2-06-ada-policy-boards.html` (open it in a browser; every board is drawn for computer at 1360 px and for phone at 390 px, then the six flows).

**What this is.** The 2.0 screens where the owner sees and changes what Ada (the CEO agent) may do: per kind of action and Desk item whether she decides, recommends or never acts, her limits, and the matters only the owner decides. The card calls this "Settings, CEO, Policy"; the 2.0 product word is Ada (GW2-01, section 4), so the screens are called Settings > Ada here (open question 5).

**How to read it.** Everything in sections 3 and 4 describes today's behaviour and is checked against the code (`packages/shared/src/ceo/policy.ts`, `apps/server/src/ceo/commands.ts`, `apps/server/src/routes/ceo.ts`, the Authority tab and `Ceo.tsx`). Anything new is marked **(proposal)**. The "internal" columns in the reference tables are for builders and are **not on any screen**.

**Provisional list.** The list of Ada's actions is today's 37. The review of Ada's abilities (GWP-311) has not landed and may add, rename or split actions. The screens treat the list as data: a new action is a new row.

## 1. Where it lives

| Option | For | Against |
| --- | --- | --- |
| A. Settings > Ada, a new Settings entry with three parts | Matches the card and the server's refusal text; 2.0 says "Ada"; settings live with settings | GW2-02 has no such entry |
| B. Keep the Authority tab on the CEO page, restyled | No navigation change | Against the 2.0 Settings map and the card |
| C. A section on the Ada chat page | Close to the chat | The chat page has no room, least of all on a phone |

**Recommendation: A.** The Settings map in GW2-02 has no CEO or Ada entry today, so the placement is a **proposal**.

### 1.1 Getting there

- **Computer:** the Settings side list becomes Overview, Computers, AI accounts, Code hosting, Tools, Phones and watches, **Ada**, Organization (proposal). Three parts as tabs: **What Ada may do**, **Limits**, **Only you decide**. The Ada chat page gets a small link "What Ada may do" to the same screen.
- **Phone:** Home > Settings > Ada shows three rows (What Ada may do, Limits, Only you decide); each opens its own screen with a back arrow. The Ada tab's header menu has the same link.
- A Desk item that Ada decided, and every limit message, links straight to the right row ("Change this in Settings > Ada").

### 1.2 Current CEO page tabs: kept, replaced or removed

The card names five tabs; the page has nine. Members have no CEO page. Tasks is for owners only.

| Tab today | In this design | Note |
| --- | --- | --- |
| Overview | Kept on the CEO page | Its 2.0 home is outside this design |
| Authority | **Replaced** by Settings > Ada (all three parts) and removed from the CEO page, with a redirect | The four panels today (what the CEO may do, owner-reserved matters, items on the desk, confidence and limits) become the three parts |
| Reporting & alerts | Kept | May move to Settings > Ada later (question 1) |
| Persona & instructions | Kept | Same |
| Memory | Kept | |
| Tasks (owner only) | Kept | |
| Topics | Kept | |
| Activity log | Kept | Settings > Ada links to it ("See what Ada did") |
| Workstations | Kept | 2.0 moves computers to Settings > Computers (separate work) |
| Budget (in ceo-agent-v3 only) | Not built, not added | Spending room is under Limits |

## 2. The model in plain words

- Three modes: **Decide** (Ada acts on her own), **Recommend** (Ada says what she would do; nothing happens until the owner says yes), **Never**. The server decides, never the prompt.
- Order of checks for one action: never-Ada's list, unknown action (refused), the action's mode, the Desk item's mode, owner-only matter (a recommendation unless handed over or covered by a standing order the owner authorized), "started by outside text" (12 sensitive actions recommend), how sure she is (below the minimum she recommends), missing evidence, then a limit reached. Only then is the action allowed.
- In the owner's own chat turn a recommendation becomes a confirmation in the chat; on a wake it becomes a Desk item.
- The policy is **one per organization**. There is no per-project policy.
- Who may do what: the owner and admins may read it (admins read only); **only the owner saves or resets**. Members have no CEO page.
- Every save is a whole policy, validated, and becomes a new version.
- Handing an owner-only matter to Ada needs a confirmation that names the risk; taking one back needs nothing.

### 2.1 Actions: 37, 31 decide and 6 recommend by default (internal column: not on screen)

| Group | Screen label (proposal) | Default | Internal |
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

Notes kept under four rows: Cancel a card: "Cancelling more than 3 cards at once is always yours." Let a team member go: "Ada benches first, then asks you." Approve what DevOps wants to do: "DevOps work that deletes or changes live systems is listed under Only you decide." Remember a rule you gave: "Only things you said or decided."

### 2.2 Items on the Desk: 28 lines, the most exact line wins (internal column: not on screen)

| Kind | Screen label (proposal) | Default | Only-you matter it belongs to | Internal |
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

The "only-you" column comes from the rule that links a Desk item to an owner-only matter (it matches by sub-kind for any kind; a DevOps approval maps to "DevOps work on live systems", and requirement gaps, failed finishes, working-branch questions and failed releases map too even though they have no line of their own). Today the screen shows these lines as "alert: Merge approval", "Any question", or title-cased internal names.

### 2.3 Never Ada's: 12 (hard never; internal column: not on screen)

Ada has no action for these whatever the policy says. A request is refused and she tells the owner where to do it. Reason today, in the server's words: "it changes who can act, what is spent or what is secret". The screen labels and reasons below are new copy (proposal).

| Screen label | Screen reason | Internal |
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

**Today these are not shown at all.** The Authority tab filters its action list by the never-Ada's check, but none of the 37 action names is in that list, so the filter removes nothing and the 12 never appear.

### 2.4 Only you decide: 14 (owner-reserved; internal column: not on screen)

Always a recommendation unless the owner hands it to Ada. All 14 can be handed over today; "which branch a repository works on" is handed over by default. The reasons are new copy (proposal).

| Screen label | Screen reason | Default | Wired to something Ada does today? | Internal |
| --- | --- | --- | --- | --- |
| What happens when a card is finished | It decides what reaches your main code. | You | No | completion_action |
| Manual checks: pass, skip or send back | You asked to check these yourself. | You | Yes (manual check items) | manual_qa |
| Finishing work: large merges and pull requests | It changes your main code. | You | Yes (large merge, requirement gap, failed finish) | finalize_merge |
| Posting to outside systems (tickets, comments) | It reaches people outside your organization. | You | Yes (outbound items) | outbound |
| Releases to your live site | Your customers see it at once. | You | No | production_deploy |
| DevOps work that deletes or changes live systems | It may not be undoable. | You | Yes (DevOps approvals) | devops_destructive |
| Budgets when work is paused | It is about money. | You | Yes (budget-paused items) | budget_paused |
| New roles and ways of working | It changes how the team works. | You | Yes (role or workflow items) | definition_approval |
| Taste rules | They speak for your taste. | You | No | taste_rules |
| Two versions of the same knowledge | It decides which knowledge is true. | You | Yes (knowledge conflict items) | vault_conflict |
| Creating repositories | It adds a place for your code on your account. | You | Yes (create repository items) | repo_create |
| Cancelling more than 3 cards at once | It stops a lot of work at once. | You | Yes (a cancel after Ada already cancelled 3 cards on her own in the last hour) | mass_cancel |
| Which branch a repository works on | Routine; each decision still shows on your Desk. | **Ada** | Yes (working-branch questions) | working_branch |
| Approving a release (version, change list, tag, release page) | It is public. | You | Yes (release items, failed releases) | release_publish |

Three of the 14 (what happens when a card is finished, releases to your live site, taste rules) are not tied to any action or Desk item in code today: handing them over changes nothing. "Budgets when work is paused" can be handed over, but raising or overriding a budget is never Ada's, so Ada can only handle such an item in other ways (wait, pause, ask). A standing order the owner authorized may cover some of these matters for that order only; the screen says so in one line.

### 2.5 Limits: 8 and "how sure Ada must be" (internal names: not on screen)

| Screen label (proposal) | Today's label | Allowed | Starting | What happens when reached (today, in code) |
| --- | --- | --- | --- | --- |
| Hires a day | Hires per day | 0 to 20 | 2 | The hire becomes a recommendation on the Desk |
| Team members in one role on one project | Agents per role per project | 1 to 20 | 3 | Same |
| Team members Ada hired working at once | Active agents the CEO may have hired | 0 to 50 | 6 | Same |
| Actions an hour | Actions per hour | 1 to 500 | 30 | A recommendation (counts actions you asked for in chat too) |
| Messages on one card a day | Messages per agent per day | 0 to 50 | 5 | A recommendation (the code counts messages per card, not per agent) |
| Actions on the same thing a day | Actions per subject per day | 1 to 200 | 3 | A recommendation (actions you ask for in your own chat message do not count) |
| Times Ada starts work an hour | Wakes per hour | 1 to 60 | 12 | Ada waits for the next free slot; nothing is lost |
| Spending room for hires and bigger models | Budget headroom for hires (0.1 to 1) | 10% to 100% (stored 0.1 to 1, step 5%) | 90% | The hire or bigger model becomes a recommendation |
| How sure Ada must be to decide | Minimum confidence to decide | 0% to 100% (stored 0 to 1, step 5%) | 75% | Below it she recommends instead |

The card text says nine limit fields: the code has eight limits plus the minimum confidence, all in one panel today. Whole numbers only, except the two shares. Today's refusal text reads: `"Hires per day" is 2 (2 used today); the owner can change it in CEO settings > Authority`.

## 3. Boards

Every board is drawn twice in `GW2-06-ada-policy-boards.html`: computer (`ada-NN`) and phone (`p-ada-NN`). Sample data as GW2-02: organization Pawsome Studio, owner Sam Okafor, admin Jonas Meyer, member Lea Park. Shorter boards show only the first rows; the full lists are on ada-01.

| Board | Screen | State |
| --- | --- | --- |
| ada-01 | What Ada may do | Starting settings |
| ada-02 | What Ada may do | Some changes, one matter handed to Ada |
| ada-03 | What Ada may do | Loading |
| ada-04 | Change one action | Choose (modal on computer, sheet on phone) |
| ada-05 | Change one action | Confirm (only when Ada gets more freedom) |
| ada-06 | What Ada may do | Saved, with Undo |
| ada-07 | What Ada may do | Conflict (changed elsewhere) |
| ada-08 | What Ada may do | Could not save (error) |
| ada-09 | Never Ada's | Locked list, one reason open |
| ada-10 | Limits | Normal |
| ada-11 | Limits | Invalid value |
| ada-12 | Limits | When a limit is reached, with the Desk item it makes |
| ada-13 | Only you decide | List |
| ada-14 | Only you decide | Hand to Ada: confirm with risk (ada-14b: passkey sheet, only if question 4 is yes) |
| ada-15 | Only you decide | Taken back, saved with Undo |
| ada-16 | Reset to defaults | Confirm, listing what goes back |
| ada-17 | Any part | Read-only (admin) |
| ada-18 | Ada settings | No access (member) |
| ada-19 | Any part | Ada not set up yet (empty) |

### 3.1 The words on each screen (use as written)

**All parts.** Title "Ada". Sub: "What Ada does on her own, what she asks you first, and her limits." Tabs: "What Ada may do", "Limits", "Only you decide".

**ada-01 and ada-02, What Ada may do**
- Summary: "Ada decides 31 kinds of action on her own and asks you first for 6. 12 things are never hers." (recomputed after changes.)
- Starting-settings callout (ada-01 only): "These are the starting settings. Change any line; you can go back to them at any time."
- Filter chips: "All", "Decides", "Recommends", "Never", "Changed by you".
- Section "Actions", grouped Desk, Cards, Team, Computers and releases, Rules and memory, Messages. Each row: label, mode chip ("Decides", "Recommends"), a "Changed" chip when it differs from the start, a chevron; the four notes from 2.1 under their rows.
- Section "Items on your Desk", grouped Questions, Approvals, Alerts, Escalations. Help: "When an item could match two lines, the more exact one counts." Rows that belong to an only-you matter show the chip "Only you" and the line "You decide this kind. Change it under Only you decide."
- Section "Never Ada's" (collapsed on phone), help: "Only you can do these, in Guildwise. Ada tells you where." Each row has a lock, the label and the chip "Never".
- Footer: "See what Ada did" (link to the Activity log), "Last changed by Sam Okafor, today 14:02" (proposal), "Reset to defaults..." (quiet danger button).
- Bottom help: "Even set to Decide, Ada asks you first when she is not sure enough, when outside text started it, when she has no rule or past decision to point to, or when a limit is reached."
- ada-02: "Cancel a card" shows Decides and Changed; "Hire a team member" shows Recommends and Changed; the tab "Only you decide" carries the badge "1 handed to Ada".

**ada-03, Loading.** Skeleton rows and the line "Loading what Ada may do".

**ada-04, Change one action.** Title is the row label, for example "Cancel a card". Options:
- "Decide": "Ada does it without asking. You see it on your Desk under Ada decided and can undo it."
- "Recommend": "Ada tells you what she would do and why. Nothing happens until you say yes." with "(starting setting)" where true.
- "Never": "Ada does not do this and does not suggest it."
- Buttons: "Save" (primary, dimmed until the choice changes), "Cancel".

**ada-05, Confirm** (only when the change gives Ada more freedom: Never or Recommend to Decide, Never to Recommend). Title: "Let Ada cancel cards on her own?" Body: "From now on Ada cancels a card when she judges it right, without asking you. You see each one on your Desk and can undo it. Cancelling more than 3 cards at once stays yours." Buttons: "Let Ada decide", "Back".

**ada-06, Saved.** Toast "Saved. Ada now decides: Cancel a card." with "Undo" for 30 seconds. Taking freedom away saves straight from ada-04 with "Saved. Ada now asks you first: Hire a team member." and Undo.

**ada-07, Conflict.** Warning: "This changed while you were looking. Sam Okafor changed "Hire a team member" to Recommend on the phone at 14:02. Your change was not saved." Buttons "Show the latest" (primary), "Apply my change again".

**ada-08, Could not save.** Danger callout: "Not saved. Guildwise could not be reached. Nothing changed." Button "Try again". A refused save reads: "Not saved. Only the owner can change what Ada may do."

**ada-09, Never Ada's.** A row open: "Delete a project. Never Ada's: it cannot be undone. Only you can do this, in the project's settings." Foot: "Ada never gets these, whatever is set above."

**ada-10, Limits.** Intro: "Ada stops and asks you when she reaches one of these. Nothing is lost: what she wanted to do waits on your Desk." One field per limit (labels in 2.5), each with the value (a number field on computer; minus, number, plus on phone), "Allowed: 0 to 20 · Starting setting: 2" and one line saying what it counts:
- Hires a day: "Team members Ada may hire on her own in one day."
- Team members in one role on one project: "Ada does not hire past this for one role on one project."
- Team members Ada hired working at once: "Hires Ada made that are still working."
- Actions an hour: "Everything Ada does in one hour, including what you ask in chat."
- Messages on one card a day: "Messages Ada posts on one card's thread in a day."
- Actions on the same thing a day: "For example the same card, team member, project or Desk item. What you ask in your own chat message does not count."
- Times Ada starts work an hour: "When reached, Ada waits for the next free slot. Nothing is lost."
- Spending room for hires and bigger models, shown as "90%": "Ada hires or moves to a bigger model only while this month's expected spend stays under this share of the budget."
- How sure Ada must be to decide, shown as "75%": "Below this, Ada recommends instead of deciding."
- Buttons: "Save limits" (primary, dimmed while unchanged or invalid), "Back to starting limits".

**ada-11, Invalid value.** The field turns red with the message under it: "Hires a day must be a whole number from 0 to 20." For shares: "Spending room must be from 10% to 100%." Empty: "Enter a number from 0 to 20." Save stays dimmed.

**ada-12, When a limit is reached.** Panel "What happens when a limit is reached": "Ada already hired 2 team members today. The tester she wants for Pawsome Booking waits for you instead:" then a drawn Desk item "Hire a tester for Pawsome Booking?", level Routine, Ada's recommendation "Hire one tester: 6 cards wait for testing.", reason "Ada reached a limit: Hires a day is 2, and 2 were used today. Change it in Settings > Ada > Limits.", buttons "Hire", "Not now". A second example: "Times Ada starts work an hour is 12. The 13th start waits until 15:05."

**ada-13, Only you decide.** Intro: "Ada always asks you about these. You can hand one to her; she then decides it like any other action." Rows (2.4): label, reason, chip "You decide" or "Ada decides" (warning colour), button "Hand to Ada..." or "Take back"; the branch matter shows "Starting setting". For the three matters with nothing wired (proposal, question 3): "Ada has nothing to decide here yet." Foot: "A standing order you approve can also cover one of these, for that order only."

**ada-14, Hand to Ada.** Title "Hand this to Ada?" Body: the label in bold, then "Ada will decide this without asking you, within her limits and how sure she must be. A wrong decision here can cost money, reach people outside your organization, or be impossible to undo. You can take it back at any time, but not what was already done." Buttons "Hand to Ada", "Cancel". **ada-14b** (only if question 4 is yes): "Confirm with your passkey" / "Handing a decision to Ada needs your passkey." / "Use passkey", "Cancel" (as the passkey sheet in GW2-02).

**ada-15, Taken back.** Toast "Taken back. You decide: Posting to outside systems." with Undo. No confirmation: saying no never needs one (GW2-01, 5.9, rule G6).

**ada-16, Reset.** Title "Go back to the starting settings?" Body "These go back:" and the list of what differs, for example "Cancel a card: Decides, back to Recommends", "Hand-over taken back: Posting to outside systems", "Handed to Ada again: Which branch a repository works on", "Hires a day: 5, back to 2", then "Ada's past decisions stay as they are." Buttons "Go back to the starting settings" (danger), "Cancel". When nothing differs the button is dimmed and the text reads "You are on the starting settings."

**ada-17, Read-only (admin).** Info callout: "Only the owner can change what Ada may do. You can read it here." All chips and values shown; no chevrons, buttons or steppers.

**ada-18, No access (member).** Empty state: "Ada's settings are for owners and admins", "Ask Sam Okafor if something Ada does needs to change.", button "Back to Settings". Settings shows no Ada entry; a direct link lands here.

**ada-19, Ada not set up.** Empty state: "Ada is being set up", "Her starting settings appear here when she is ready.", button "Back to Settings".

## 4. Flows

Drawn as numbered frames in the board page. Variants are dashed.

- **(a) Owner reviews what Ada may do.** 1 Settings (phone: Home, then Settings). 2 Ada (ada-01). 3 Filter "Recommends". 4 Open "Let a team member go" to read the options, then Cancel (ada-04). 5 Open "Never Ada's", tap "Delete a project" (ada-09). 6 Part "Only you decide" (ada-13). 7 Part "Limits" (ada-10).
- **(b) Owner hands one action to Ada.** 1 ada-01. 2 Tap "Cancel a card" (ada-04). 3 Choose Decide, Save. 4 Confirm "Let Ada decide" (ada-05). 5 Saved with Undo (ada-06). Variant b2, an only-you matter: ada-13, "Hand to Ada..." on "Posting to outside systems", ada-14 (passkey frame if question 4 is yes), saved and the row shows "Ada decides". Variant b3, conflict: at step 4 the save meets a newer version, ada-07, "Show the latest", the row shows Sam's change from the phone, apply again if still wanted.
- **(c) Owner takes an action back.** 1 ada-02. 2 Tap "Hire a team member" (Decides). 3 Choose Recommend, Save (no confirmation). 4 Toast with Undo (ada-06). Variant c2: ada-13, "Take back", ada-15.
- **(d) Owner changes a limit, including an invalid value.** 1 Limits (ada-10). 2 Type 25 in "Hires a day". 3 The message of ada-11 shows and Save stays dimmed. 4 Type 5. 5 "Save limits". 6 Toast "Limits saved." with Undo. Later (ada-12) a hire past the limit arrives on the Desk.
- **(e) Owner resets to defaults.** 1 ada-02. 2 "Reset to defaults...". 3 ada-16 lists what goes back. 4 Confirm. 5 ada-01 with the toast "Back to the starting settings." (no Undo; the history keeps the old version).
- **(f) A non-owner opens the screen.** Admin Jonas: Settings > Ada, ada-17, all three parts read only. Member Lea: Settings shows no Ada entry; a direct link shows ada-18.

## 5. Words

Every label, help line, empty state, error and confirmation is in section 3.1 and in the boards. No type, field or key name appears on a board; the internal columns above are for builders only.

**Glossary**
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

## 6. Every difference from today

1. Place: the Authority tab on the CEO page becomes Settings > Ada; the tab is removed with a redirect.
2. Never Ada's (12) are shown, locked, with reasons; today they are not shown.
3. Each change saves on its own with Undo (limits keep one Save); today one page draft and one Save. (Proposal; question 7.)
4. Loosening asks for a confirmation and tightening never does; today only hand-overs confirm.
5. A conflict is detected and shown; today the client's version is ignored and the last save wins silently. Needs an expected-version check in the API (proposal).
6. Reset lists what goes back and counts as the confirmation for handing the branch matter to Ada again; today the dialog is generic and **a reset is refused when the branch matter was taken back** (a bug in today's code, raised separately, not fixed here).
7. Desk lines use plain labels; today they show "alert: ...", "Any question" and title-cased internal names.
8. Desk lines that belong to an only-you matter show "Only you" and cannot be set to Decide while not handed over; today they can be set to Decide with no effect.
9. Spending room and confidence are shown as percentages; today spending room is a decimal with "(0.1 to 1)" in the label.
10. An invalid value shows a full sentence; today only the range.
11. Limit and never-Ada's refusal texts point to Settings > Ada; today they say "CEO settings > Authority" and "Settings, CEO, Policy".
12. "Messages on one card a day" names what the code counts; today "Messages per agent per day".
13. "Last changed by ..., when" replaces "Policy version N" (needs who and when in the policy response; proposal).
14. An optional passkey for handing over and loosening (question 4); today none, on any device, although a "Confirm it's you" step exists.
15. Plain labels for all 37 actions and 14 only-you matters, and a reason for each only-you matter and each never-Ada's item (new copy).
16. Three only-you matters have nothing wired and the budget matter cannot raise a budget; the screen says so (question 3).
17. Where the design documents and the code disagree today:
    - ceo-agent.md 3.2 lists project settings, members and invitations, secrets, and changing Ada's own policy or settings as owner-reserved and delegable. The code makes members, secrets, Ada's policy and Ada's settings never-Ada's, and has no action for project settings.
    - ceo-agent.md 3.2 gives a hand-over an expiry date; the code has none.
    - ceo-agent-v3 3.1 makes the card's completion action locked at never; the code makes it owner-only and delegable (and not wired).
    - ceo-agent-v3 section 8 has a Budget tab and a starting preset (Cautious or Standard); neither was built.
    - ceo-agent-v3 3.2 has other caps (fires per day, pauses per day, answers per hour, new monthly cost share) than the code's eight limits.
    - ceo-agent-v3 3.2 asks for a typed confirmation of a hand-over and shows it in the daily report for 7 days; the code asks for a click.
18. The round-1 "Authority matrix" board (business agents' money limits) is a different thing, is carried unchanged, and is not touched by this design.

## 7. Open questions for the owner

1. **Which CEO page tabs move or disappear?** a) Only Authority moves to Settings > Ada, the rest stay; b) Authority, Reporting & alerts and Persona & instructions all move, the CEO page keeps Overview, Memory, Tasks, Topics, Activity; c) the CEO page goes and everything moves. **Recommend a** for 2.0, then b in a later round.
2. **May any only-you matter be handed to Ada?** a) All 14, as today; b) none, the hand-over goes; c) all except live-site releases, DevOps work on live systems, budgets and releases. **Recommend a**: the confirmation names the risk, and today's start already hands the branch matter over.
3. **The three only-you matters that do nothing today** (what happens when a card is finished, releases to your live site, taste rules), and the budget one: a) show them with "Ada has nothing to decide here yet"; b) hide them until wired; c) wire them (separate build work). **Recommend a.**
4. **An extra confirmation for giving Ada more freedom?** a) none (today); b) passkey on phone only; c) passkey (or "Confirm it's you" where no passkey exists) on every device, for handing over an only-you matter and for moving any action to Decide; taking back never asks (follows rule G6); d) passkey only for hand-overs. **Recommend c.**
5. **Name in Settings:** a) "Ada"; b) "CEO"; c) the name the owner gave Ada. **Recommend a**, the 2.0 product word.
6. **Per project or organization-wide?** a) one policy for the organization, as today; b) organization policy plus per-project overrides for Desk items only; c) a full policy per project. **Recommend a**; revisit b when an owner runs projects with different risk.
7. **Save each change or one Save?** a) each change saves with 30 seconds of Undo, limits keep one Save; b) one Save for the page, as today. **Recommend a.**
8. **Should a hand-over expire?** a) no, as today, shown as "Handed to Ada on 18 Dec"; b) after 30 days; c) the owner picks a date. **Recommend a.**
9. **Show the change history?** a) a "Last changed by, when" line and a link to Activity; b) a full list of policy versions with what changed; c) nothing. **Recommend a.**
10. **A starting preset (Cautious or Standard) when Ada is set up?** a) no, one set of starting settings; b) add the choice to the 2.0 setup. **Recommend a.**

## 8. Build cards to write after approval (outline only, none created)

1. Settings > Ada screens (web): three parts, all states, phone and computer, plain labels in one shared table; remove the Authority tab with a redirect.
2. Save with an expected version (server and shared): a conflict answer with who and when; the policy answer carries last changed by and when.
3. Reset fix: a reset counts as the confirmation for the branch hand-over.
4. Refusal texts point to Settings > Ada (server).
5. Passkey or "Confirm it's you" for loosening changes (only if question 4 is b, c or d).
6. Follow-ups by answer: wire or hide the three idle only-you matters (question 3); move further tabs (question 1).
