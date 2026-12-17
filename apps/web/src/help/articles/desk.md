---
title: Your desk
summary: Desk items and kinds, your desk, blocking, answering questions, standing orders, the ledger.
keywords: [desk, question, approval, blocking, standing order, ledger]
order: 8
---

The **desk** is where every question and approval reaches you. Cards that wait on a question do not move forward until you answer. The **Desk** page shows every item waiting for you, with filters (**All**, **Blocking**, **Questions**, **Approvals**, **Notices**, **Handled by CEO**, **CEO decisions** and **Snoozed**) and a sort order (Priority, Oldest, Newest). The list shows one row per item (who asks, the question, the project, its age and its level), split into **Waiting on you** first, then **For your information**. The list header says how many wait ("2 waiting"), and the filters apply to both sections. On a computer the open item shows next to the list, one at a time; **Previous** and **Next** move through the list, and after you act on an item the next one opens. On a phone the list comes first; tap a row to open the item on its own page, and **All** takes you back. **History** lists what you decided, with the device each decision was made on.

## Desk items {#desk-items}

Each item shows:

- **What kind it is**: a kind badge (Question, Approval, Escalation, Alert or Rating) and, where it is more specific, a label such as DevOps approval (on a team member's workstation both an Owner or Admin and the machine's user have to agree; the item stays open until they have, see [Who approves](/help/devops-and-hygiene#devops-engineer)), Waiting for your approval on a workstation, Merge approval, Outbound update, Posting failed, Create repository, Budget warning, Budget paused, Phase done, Vault conflict, Daily report or CEO decision.
- **Who asked**: the agent and its role.
- **What they are doing**: which card or project.
- **The question**: with options and a recommendation.
- **How many cards are blocked**: a count of cards waiting on this answer, and the item's age.
- **What it holds** (Waiting on you): for example "Holds GWP-45: merge". An item that stopped waiting on its own shows why, for example "GWP-45 merged at 01:57, no longer needs you".

The desk also has the filters **Handled by CEO** and **CEO decisions**. A question or escalation that has a recommendation from the CEO offers **Accept recommendation**, which answers with exactly what is recommended (not offered for vault conflicts). The CEO's daily report arrives as a **Daily report** item; older daily reports, written by the BA, stay on the desk with the same label. See [Questions from agents and escalation](/help/your-ceo#escalation).

Alerts, approvals and notices also have **Ask DevOps about this**, which opens a request to the DevOps engineer with the item attached.

Some items are urgent: approval requests, blocking questions, pinned alerts and cards that keep failing. Everything else can wait up to 10 minutes while your CEO reviews it first. The CEO never blocks an item: if it has not looked within 10 minutes, the item reaches you unchanged.

## CEO decisions {#ceo-decisions}

If you have a CEO, the things it decided for you appear under **CEO decisions** at the bottom of the desk (and under the **CEO decisions** filter). They are information: no notification, not blocking, and not counted in the open total. Each shows what was asked, the decision and the reason, the card and "CEO decision · name".

- **Acknowledge** marks it read; **Acknowledge all** marks every open one read at once.
- **Correct** is for a wrong decision: write what the right decision is. The CEO remembers it (visible on the CEO's **Memory** tab), then the CEO and the BA discuss it: the BA analyses why it went wrong, what already happened because of it, and proposes fix cards; the CEO replies (agrees or disagrees, what it got wrong, the lesson; your correction always stands); the BA creates the fix cards in the right projects. The item shows this as a timeline and a chip: **Under review**, then **Lesson recorded · N fix cards**. It needs nothing from you and sends no notification. Tick **Apply the correction now** (Owner) to also re-open the question where that is possible.

Owners and Admins can acknowledge and correct. See [Your CEO](/help/your-ceo#decisions).

## Blocking {#blocking}

An item is **Waiting on you** (blocking) when a card, deploy or release cannot move until you act. For example, a large merge waits for your approval, or an agent needs a decision before it can continue. Waiting items carry the **Blocking** badge, sit in the first section and show what they hold. The app badge and push notifications count only these.

Everything else is **For your information**: alerts, progress notes, summaries, non-blocking questions, and items whose card has moved on. An item moves there by itself when what it held moves on (its card is merged, done or cancelled); a decision that was made elsewhere closes the item instead.

## Answering a question {#answering}

To answer a desk item:

1. Find the item on the desk.
2. Choose an option (the recommended one is pre-selected) and/or type your own text in the note box. Typed text replaces the option's text.
3. Pick what to **Add to ledger as** (see below).
4. Optional, Owner only, when you have a CEO: tick **Remember this for the CEO** to have the CEO keep the answer as a rule. Proposed rules wait on the CEO's **Memory** tab for your **Keep** or **Drop** (see [Your CEO](/help/your-ceo#memory)).
5. Click **Answer**.

Your answer is recorded in the ledger (shared with future agents), the card is unblocked, and the asking agent's next shift includes your answer. A waiting question has **Decline**, which closes it without an answer and tells the asker you declined (you confirm first). On an item for your information, **Dismiss** closes it as read in one click, with **Undo**.

Only people who may answer see the form; on a card with the default policy only the card's owner can answer, and others see the item read only (see the decision policy on the card).

## Mark all as read and Restore {#mark-all-as-read}

**Mark all as read** in the For your information header dismisses every item that section shows (within the active filter) in one click. The message says how many ("3 items marked as read") and **Undo** brings them all back. It never touches a Waiting on you item: the server checks each one again. Items whose Dismiss would decide something, such as a stopped release (Dismiss abandons it), a mapping question or a DevOps question (Dismiss refuses the request), keep their own buttons and stay.

Dismissed items stay in **History**, marked **Dismissed**, with **Restore**. Restore puts the item back in the section it belongs in now. If the same thing happens again after you dismissed it, a new item shows on the desk.

## The test copy of a card {#test-copy}

When a card's test copy is running on your computer, its Desk item shows a **Test copy** line with **Open it** (the copy's own web address, opened in a new tab) and **Try the change**, and a **Copy** button for the address. Only you, the owner of the organization, see it and can open it, also from your phone; anyone who gets the link sees that only the owner can open it. The line is shown only while the copy runs and goes away when it stops. See [The address of a test copy](projects.md#test-copy-address) for the states and what each failure means.

## Waiting on a workstation {#workstation-holds}

When one of your workstations holds something until you say yes (a DevOps task, an environment, a deploy, a recipe change), one pinned item appears on your desk: **Waiting for your approval on <workstation>**. Only you, as the workstation's owner, see it, in every organization you use. It shows what is asked, the card it is for, the workstation, how long it has waited and the exact command to approve it on that computer.

- The **Workstations** link in the sidebar carries a number: how many such requests wait for you. Each workstation row shows its own count, and a card that waits shows **Waiting for approval on <workstation>** with a link to the approvals page.
- **Deny** refuses it on the workstation (needs runner 1.10.2; on an older runner the dialog gives the command to run on that computer).
- **Approve with passkey** appears only for the two kinds a passkey may approve (a redeploy at a new commit, a recipe change), and only when the workstation trusts one of your passkeys. Everything else is approved on that computer. **Open approvals page** is always there. The website never approves for you.
- The item closes by itself when the request is approved or refused anywhere (here, the approvals page, the terminal, **Approvals on this computer**) or when the workstation drops it. If the workstation goes offline the item stays open and says so until it reports again.
- You get a push notification once for each new request. Turn it off with **Workstation approvals** under your notification settings. The daily report lists requests that have waited more than an hour.

## Approve from a notification {#from-notification}

A push notification for a decision shows buttons that depend on its level (see the item's **Routine** or **Needs your passkey** mark):

- **Routine** items (questions, plan approvals, tool installs from the trusted list, retries) show their answers, such as **Approve** or the first option, and **Not now**. When **Answer from notifications** is on, a tap answers at once: no page opens, and it works with the app closed. The notification then says **Approved** (or **Answered: ...**) and **... carries on**, with **Undo · 30 s**. For 30 seconds **Undo** takes the answer back and the item stays on your Desk unanswered. The agent gets the answer only once the 30 seconds are over, also if the server restarts in between.
- **Needs your passkey** items (code merges, releases to your live site, new access for an agent, secrets, spending, deleting) only show **Review** and **Not now**. **Review** opens the item, where you confirm it the usual way. They can never be approved from a notification: the server refuses it even with a valid button.
- **Not now** puts the notification away. It answers nothing, changes nothing on the item and never needs a passkey.

**Answer from notifications** is in **Settings > Your account > Notifications**. It is on once you add a phone, and one switch turns it off for all your devices. If you never changed it and have no phone, a button opens a small page that shows the item and waits for you to press the button, as before: opening the link changes nothing.

The same setting is **What your wrist may decide** on **Settings > Phones and watches**: **Routine decisions** (on unless you change it) or **Nothing: just tell me**. With **Nothing: just tell me**, a notification only shows **Review**, which opens the item; the server refuses an answer from an older button too.

**Phones and watches** lists the devices your notifications reach, with what each may decide (**Passkey · may decide everything**, **No passkey · routine decisions only**), and lets you remove one. **Quiet hours** there hold routine decisions between the times you set, in your own time zone: they reach you when the quiet hours end (at most five at once; the rest wait on your Desk). Anything that needs your passkey still comes through. **Send a test** sends a test notification to one device or all of them, with the buttons your setting allows; its buttons only open the page and change nothing.

A button works **once**, for **15 minutes**, and only for you. If it cannot answer, a notification says why: **This button expired**, **Already used**, **Already decided**, **Needs your passkey**, or **Not answered** (for example when you are offline: nothing is answered later). One-tap answers work in Chrome on Android and on a computer; other browsers open the page as before. Code approvals show **Review** and **Not now** only, so you see the diff first. Every tap, undo, delivery, refusal and Not now is on the audit log (Organization, Audit log).

## Reminders {#reminders}

A question, approval, escalation or digest rating that is still open after **3 days** reminds the person it is waiting for: a notification on their devices (the **Reminders for open items** category in notification settings) and a **Reminded** mark on the item. It repeats at most once per period. An item that sits with an agent is handed back to the agent once instead.

Use **Snooze** on an item to hide it from your desk, and hold its reminders back, for a day up to two weeks. It comes back by itself when the time is up. Only you stop seeing it: others who can see the item still do. Find your snoozed items under **Snoozed**, where each one shows when it comes back and has **Unsnooze**. An item also comes back at once when it is escalated, asked again, merged with a question that blocks more work, reopened, or starts blocking its card. A size exception cannot be snoozed. An Owner or Admin changes the period, or turns reminders off with 0, under **Settings > General > Reminders for open items**.

A pull request that waits for you (it timed out twice within its size budget, it waits for you to start a review by hand, or it needs your approval to spend past the daily review limit) reminds you once when you have not acted for **2 working days**. Working days are Monday to Friday in your own time zone (set in your profile; UTC if none). Public holidays are not skipped, and a wait that starts on a Saturday or Sunday counts from Monday morning. You get a notification and a reminder on your Desk. Nothing else changes: the pull request stays **not reviewed** until you act, and acting on it removes the reminder.

## Standing orders {#standing-orders}

**Standing orders** are recurring instructions that show up in every agent's shift. Use them for:
- Team policies (e.g., "all PRs must have unit tests").
- Context (e.g., "we are migrating from X to Y").
- Decisions that affect multiple cards (e.g., "use the new auth system").

To add a standing order:

1. Click **Add to ledger** on the Desk page, or **Add entry** on the Ledger page.
2. Choose the **Kind** (**Standing order**), leave the **Project** blank for every project or pick one, and give it a **Title** and the **Text**.
3. Click **Add to ledger**.

Standing orders show up in agents' shift instructions automatically.

You can also create standing orders when answering a desk question: choose **Standing order (this project)** or **Standing order (every project)** under **Add to ledger as**, and it is added when you click **Answer**.

## Adding to the ledger {#adding-to-ledger}

When you answer a desk question, **Add to ledger as** decides how it is saved:

- **Decision (project log)**: the default. A choice you made, recorded for history.
- **Requirement (this card)**: a rule for that card's work.
- **Standing order (this project)** or **Standing order (every project)**: an instruction every agent loads at the start of a shift.

The ledger stores it and future agents can search it. See [Ledger and vaults](/help/ledger-and-vaults#ledger).

## Size exceptions {#size-exceptions}

When the CEO asks to let an over-budget pull request stay as one, the item shows its reason and the size against the budget. **Approve** or **Reject** it. If you do not answer within 2 working days it lapses and the pull request goes back to its author to split; you are not reminded.

The size budget is set per project under **Review settings**. See [PR-only repositories](/help/projects#pr-only-repositories).
