# GWP-257 (2.0 C5): Wear OS check on a real watch: test design

Status: design, revised after GWP-260 (C2, one-tap answer from a notification) and GWP-261 (C1, two Desk levels) landed. Checked against `681801279` (the C2 merge). The revision changes assumption 1 only (section 6): tool-install items get no buttons in the landed code, and with the switch off there is no `Not now`. All other assumptions held. The expected words below now come from the landed code, not the C2 design.

This card changes no code. This document is the test protocol, the expected results, the gaps already predictable from the code and the boards, and the template for the test note. The test itself needs a person with real devices.

## 1. Question

Do the notification buttons that C2 puts on Desk pushes reach a Wear OS watch (for example a Pixel Watch) and a Samsung Galaxy Watch, from the Guildwise web app installed on an Android phone? Do they show the drawn words, and does tapping them on the watch take effect on the Desk? What must the user switch on? Can GW2-01-SPEC s9, "Notification buttons from the Android web app on a real Wear OS watch (C5)", be marked verified?

## 2. Findings

### 2.1 How a button gets from the server to the wrist (landed code)

1. `apps/server/src/push/notifier.ts` `onDeskItem` sends a `desk_blocking` push with `urgency: high` and TTL 24 h (`sender.ts`) for an item that is Waiting on you. It goes to the addressee, the card owner, the project owners or the org managers. The person who caused the item is never notified, so the test user must **not** be the one who raised the item. The payload's `tag` is `desk_blocking:<item id>`. It also carries `deskItemId` and `level`.
2. Title and body come from `deskNoticeText`: a question has the title `Question on <REF>` (or `A question for you` without a card), with the question as the body. Other items have the title `<REF>: <title>` and the body as the body.
3. Buttons come from `pushActionsFor` (`apps/server/src/push/desk-actions.ts`):
   - **Passkey item** (C1 level `passkey`): `Review` · `Not now`. No token is issued. `Review` opens `/desk#desk-item-<id>`.
   - **Routine item** with one-tap actions (`quickActionsOf`): a **question** gives up to `MAX_PUSH_ACTIONS` = 2 of its options, recommended first, with labels cut at 36 characters. An **approval without options** gives `Approve` and `Reject`. With "Answer from notifications" on, each answer is `mode: direct`, and `Not now` is added at the end. With it off, the answers open the confirm page (`/m/desk/<token>`) as before, and there is **no** `Not now`.
   - **Nothing** for `manual_qa`, `approval_step`, `playbook_workstation`, `ceo_decision`, for approvals that have options, and for every **tool-install item** (kind `tool`). `quickActionsOf` handles only `approval` and `question`, so a routine trusted-list tool install arrives with no buttons (gap G9).
4. `apps/web/public/sw.js` (cache `v2`) shows at most `min(3, Notification.maxActions || 2)` buttons. With a `Not now`, it shows the first `max - 1` answers and then `Not now`. On Chrome for Android (`maxActions` = 2), a routine item therefore shows **one answer + `Not now`**: `<recommended option>` · `Not now` for a question, `Approve` · `Not now` for an approval. `Reject` and the second option are not shown (G1).
5. A tap on a `direct` button runs `notificationclick` in the service worker **on the phone**. It closes the notification and POSTs `/api/m/desk/<token>/direct` with the session cookie (10 s timeout). The server holds the answer for 30 s (`desk_pending_answers`) and returns the result. The service worker then shows a replacement notification with the same tag: `Approved` / `Rejected` / `Answered: <label>`, body `<agent name> carries on` (or `The team carries on`), and one button, `Undo · 30 s`. A worker delivers the held answer 30 to about 35 s after the tap.
6. `Undo · 30 s` POSTs `/api/m/desk/undo/<undoToken>`. On success it shows the original notification again with fresh buttons. When it is too late, it shows `Too late to undo` / `<who> already has your answer. Open the Desk to see it.`. When the phone is offline, it shows `Could not undo` / `You are offline. Open the Desk to undo it there.`.
7. Failed states are follow-up notifications with the same tag (service worker `FAILED`, server `FAILED_WORDS`):

   | Case | Title | Body |
   |---|---|---|
   | already answered elsewhere | `Already decided` | `Somebody decided this already. Open the Desk to see how.` |
   | button older than 15 min | `This button expired` | `Buttons last 15 minutes. Open the Desk to decide.` |
   | button already used | `Already used` | `This button works once. Open the Desk to see what happened.` |
   | item is passkey | `Needs your passkey` | `Open it on your phone or computer to decide.` |
   | phone offline | `Not answered` | `You are offline. Nothing was answered.` |
   | anything else | `Not answered` | `You can no longer answer this. Open the Desk to see it.` |

   If the phone is signed out, or the switch was turned off after the push was sent (409 `setting_off`), the confirm page opens on the phone instead.
8. `Not now` POSTs `/api/m/desk/not-now`. The item stays open and waiting, and an audit entry `not_now` is written. No passkey is asked.
9. Audit: `DeskNotificationActionTaken` with `outcome` `applied` (at the tap, with `undoUntil`), `undone`, `delivered` (after the window), `refused` (with `reason`) or `not_now`, plus `channel: notification` and the device label of the push subscription (for example `Android · Chrome`).
10. Chrome on Android posts an ordinary Android notification, under the WebAPK's own app name ("Guildwise") when the app was installed as a WebAPK, and under "Chrome" when it was added as a plain shortcut. Each web action becomes an Android notification action. Wear OS bridges phone notifications to the watch by default and shows the phone notification's actions, plus its own "Open on phone". A tap on the watch fires the action **on the phone**, so the phone needs network access. The watch only needs its link to the phone. Nobody has observed this with Guildwise yet.

### 2.2 What the boards draw for the watch (GW2-02-SCREENS, GW2-boards-5)

| Board | Drawn |
|---|---|
| wt-02 question | `Guildwise` · `Margaret · PAW` · question · one-line reason · **three** buttons: two answers + `Not now` |
| wt-03 tool | `Atlas · PAW` · `Install the Stripe tool on Sam's PC` · reason · `Approve` · `Not now` |
| wt-04 done | `Approved` · `Atlas carries on` · `Undo · 30 s` · `Next (2)` |
| wt-05 passkey | `Atlas · PAW` · title · reason · `Needs your passkey` · `Open on phone` · `Not now` |
| wt-01 / wt-06 | watch face complication `3 need you` / `All clear` (C6, parked) |
| d-02 / d-03 | "Wear OS and Galaxy Watch: Buttons on your wrist, straight from your Android phone. Nothing to install." |
| s-08 | device list incl. "Sam's Galaxy Watch · No passkey · routine decisions only" |

GW2-01-SPEC s4 is a table of **terms** only ("Routine", "Needs your passkey", "Desk", "Team", …). It contains no button words. "Use the s4 wording" therefore means two checks:
- the terms from s4 appear as written wherever they are shown;
- the button and state words match the drawn boards (p-05, p-06, wt-02…wt-05) and the C2 word table (GWP-260 design s5), which section 2.1 above restates from the landed code.

The note must say which of the two sources each word was checked against.

### 2.3 Gaps predictable before the test (to confirm or refute on the device)

These come from reading the landed code. The tester records what really happens and posts confirmed gaps in the card thread (AC 6). None of them is fixed on this card.

| # | Expected gap | Why (landed code) | Board |
|---|---|---|---|
| G1 | A routine question shows **one** answer + `Not now`, not two answers + `Not now`. A routine approval shows `Approve` · `Not now`, no `Reject` | `MAX_PUSH_ACTIONS` = 2 and Chrome's `maxActions` = 2; `shownButtons` keeps `max - 1` answers + Not now | wt-02 |
| G2 | The title reads `Question on <REF>` (question as body) or `<REF>: <title>`, not `<Agent> · <PROJECT>` + question + reason | `deskNoticeText` | wt-02, wt-03 |
| G3 | A passkey item shows `Review` · `Not now` plus the system's own "Open on phone", not `Needs your passkey` / `Open on phone` / `Not now` | `pushActionsFor` follows p-06. Wear OS adds its own action | wt-05 |
| G4 | No `Next (2)` after answering | A notification cannot carry a next-item pager | wt-04 |
| G5 | The answered notification may or may not show `Undo · 30 s` as a tappable action on the watch | The service worker replaces the notification (same tag, `renotify: false`). Whether the watch re-bridges the replacement has not been observed | wt-04 |
| G6 | An item answered on the Desk leaves the old notification on the watch. Tapping it gives `Already decided` | No push closes a notification when an item closes | (failed state) |
| G7 | Chrome may add an action of its own (for example "Site settings" or "Unsubscribe", depending on the version), which can push a Guildwise button off the watch | Chrome behaviour varies by version | p-05, wt-03 |
| G8 | No watch-face count | C6 parked; not part of this card | wt-01, wt-06 |
| G9 | A routine tool install from the trusted list arrives with **no buttons** (not `Approve` · `Not now`) | `quickActionsOf` returns nothing for kind `tool`; `pushActionsFor` then returns nothing for a routine item. This is a defect against p-05/wt-03 and the switch's own help text ("tool installs from the trusted list"). Seen in code; confirm on the device if such an item can be raised | p-05, wt-03 |

## 3. Options

| | A. Owner (or a person they name) runs the session with the protocol below, then a tester or builder writes up the note from their photos and notes | B. An agent stage runs the test | C. Emulators |
|---|---|---|---|
| Real hardware | yes | no hands, no devices | refused by the card |
| Evidence | photos or recordings from both watches | none | not accepted |

**Recommendation: A.** The Build stage of this card produces no code. It does three things:
1. It checks that C2 is deployed.
2. It asks the owner, with `aom question`, whether the devices and a person to run the session are available, attaching this protocol.
3. Once the owner's photos, recordings and filled checklist arrive (card attachments), it writes the test note and posts the gaps in the thread.

If the devices are not available, it says so in the card thread and does not substitute (card constraint).

## 4. Design of the test

### 4.1 Preconditions (record each in the note)

1. C2 (GWP-260) is merged **and deployed** to the environment under test. Record the URL and the deployed commit (the server's version endpoint or footer, or the deploy record). The commit must contain `681801279` or later.
2. C1 (GWP-261) is in the same build: C2's code uses C1's level rules directly, so a build with C2 has C1. Record it; no separate check is needed.
3. A **test org** (for example "Watch test") with one project, one runner computer and one agent that can raise Desk items. Use no customer data. The test user is the project owner or card owner, so that pushes reach them. Items are raised by the agent, never by the test user (actor exclusion).
4. The phone has the app installed from Chrome ("Install app" / "Add to Home screen") and is signed in. Notifications are allowed through the in-app prompt. Under **Settings > Notifications**, the phone is listed under "Your devices". Under the heading **Answer from notifications**, the switch **Routine decisions** is on. It is on by default once a phone (a push subscription labelled Android, iPhone or iPad) is added. Without a phone it reads "On once you add a phone.".
5. **Service worker update:** the phone has opened the app once after the C2 deploy and accepted "Update available" (`sw.js` is now `v2` and does not skip waiting). Without this, the watch shows the old buttons that open a page.
6. "Send a test" (Settings > Notifications, `/api/push/test`) reaches the watch. This checks the mirroring settings before any Desk item is used. The test push has no buttons.

### 4.2 Test items (raise a fresh one for each case: tokens are single-use)

| Item | How to raise it | Expected buttons on Chrome Android |
|---|---|---|
| Q (routine question, two options) | Agent raises a blocking question to the owner with two short options and a recommendation, for example `Refund until 24 h before` (recommended) / `Never refund`. A plain question is routine | `Refund until 24 h before` · `Not now` (G1) |
| A (routine approval, no options) | An approval whose sub-kind C1 lists as a plan approval and that has no options (for example a `taste_rule` or `project_skills_review` approval). On the Desk, check that it shows the routine line and no options. An approval with no sub-kind is passkey | `Approve` · `Not now` (G1) |
| P (passkey item) | Any approval C1 classes "Needs your passkey" (for example a code merge, a DevOps or access approval, or an approval with no sub-kind) | `Review` · `Not now` |
| T (optional, trusted tool install) | A tool install from the trusted list, if the test org can raise one | expected: **no buttons** (G9) |

If no routine approval is reachable in the test org, run A's cases with Q, and say so in the note.

### 4.3 Cases, run on each watch (W = watch case id used in the note)

Keep the phone **locked, screen off** during W-1 to W-9. Both Wear OS and the Galaxy watch can hold back mirroring while the phone is in use. Keep the app **closed** (swiped away) for at least one routine case.

| Id | Step | Record |
|---|---|---|
| W-1 | Raise Q. | Arrives on the watch? Seconds after it shows on the phone. Photo of the watch. |
| W-2 | Read the watch notification. | Title, body, every button in order, as shown (including system or Chrome extras). Compare with wt-02/wt-03 and section 2.1. Pass when every Guildwise button the phone shows is also on the watch with the same words. |
| W-3 | Tap button 1 (the answer, or `Approve` on A) on the watch. | What the watch shows next (expected: `Answered: <label>` or `Approved`, `<agent> carries on`, `Undo · 30 s`). After 35 s, the Desk in the app shows the item answered with that answer. The audit shows the notification answer (`applied`, then `delivered`) with the phone as device. |
| W-4 | Raise a new Q (or A); tap button 2 on the watch (on Chrome Android this is `Not now`). | The notification goes away. The item **stays waiting** on the Desk, with a `not_now` audit entry. |
| W-5 | Raise a new Q; tap the answer, then `Undo · 30 s` on the watch within 30 s. | The original notification comes back with fresh buttons? The Desk item is unanswered after 35 s, and the audit shows `undone`. If Undo is not on the watch, record G5. |
| W-6 | Raise a new Q; answer it on the Desk (computer); then tap its answer button on the watch. | Exact text the watch shows (expected `Already decided` / `Somebody decided this already. Open the Desk to see how.`). Nothing changes on the Desk. |
| W-7 | Disconnect the watch: turn **off Bluetooth on the phone and Wi-Fi/LTE on the watch**. Raise a new Q, wait 1 minute, reconnect. | Does it arrive on reconnect, and after how long? Do the buttons still work? Also record what the watch shows while disconnected. |
| W-8 | Variant of W-7: the watch on Wi-Fi, the phone's Bluetooth off. | Does it arrive through the cloud? Do the buttons work? (Rare case: thread only.) |
| W-9 | Raise P. | Buttons shown (expect G3). Tap `Review`: what happens on the watch and the phone? (It should open the item on the Desk on the phone after unlock.) Tap `Not now` on a second P: no passkey is asked, and the item stays waiting. |
| W-10 | Settings > Notifications > Answer from notifications: turn **Routine decisions** off. Raise Q, read the watch, tap an answer. | Expected: two answers and no `Not now`. The answer is **not** applied, and the confirm page opens on the phone (old way). Turn the switch back on afterwards. |
| W-11 (optional) | Raise T. | Buttons shown (expected none, G9). |

W-1 to W-4 decide pass/fail for the acceptance criteria. W-5 to W-11 are recorded as observations. A failure there is a gap or defect for the thread, not a fail of s9.

### 4.4 Settings to record (the AC 4 list)

Write down every toggle actually changed, **with the words on screen in that version** (they differ between Android, Pixel Watch app and Galaxy Wearable versions). Expected places:

Phone (Android):
- Chrome site permission: Chrome > ⋮ > Settings > Site settings > Notifications > the Guildwise site: Allowed.
- App notifications: Settings > Apps > Guildwise (or Chrome, if it was installed as a shortcut) > Notifications > "All Guildwise notifications" on. Also the channel Chrome creates for the site.
- Battery: Settings > Apps > Guildwise / Chrome > Battery > "Unrestricted" (or not optimised). Record whether it was needed: Doze can delay pushes otherwise.
- Do Not Disturb / Modes / Bedtime off, or Guildwise allowed as an exception.
- In the app: Settings > Notifications: device listed under "Your devices"; "Answer from notifications" > "Routine decisions" on; quiet hours off for the test.

Pixel Watch / Wear OS companion app:
- Notifications: Guildwise (or Chrome) is not blocked or muted. Record whether the app appears in the list under its own name or as Chrome.
- Watch settings: Do Not Disturb, Bedtime and Theater mode off.

Galaxy Wearable app:
- Watch settings > Notifications: "Phone notifications on watch" (record the option: "Show when not using phone" vs "Always show on both").
- Watch settings > Notifications > App notifications: Guildwise (or Chrome) on.
- Advanced: note "Smart device selection", if present, because it holds back watch notifications while the phone is in use.

### 4.5 Privacy (constraint)

- Crop every phone screenshot showing a `/m/desk/...` URL (the confirm page address bar shows the token). Also crop the audit log rows' ids, the user email, and the org name if it is not a test name.
- Use the test org only. Photos of the watch need no cropping, beyond any personal watch-face data.
- Do not commit photos or recordings to the repository. Attach them to the card only.

## 5. The test note (deliverable)

The note is attached to GWP-257. It may also be committed as `docs/investigations/GWP-257-wear-os-test-note.md`, which is documentation only, without images. Template:

```markdown
# Wear OS / Galaxy Watch notification buttons: test note
Date · Tester · Environment URL · Deployed commit (contains C2 681801279) · Test org (name only)

## Devices
| | Model | OS version | App / companion version |
| Phone | | Android … | Chrome … ; installed as WebAPK / shortcut |
| Wear OS watch | | Wear OS … | Pixel Watch / Wear OS app … |
| Galaxy Watch | | Wear OS … / One UI Watch … | Galaxy Wearable … |

## Settings switched on (exact screen words)
Phone: …   Wear OS app: …   Galaxy Wearable: …   In Guildwise: …

## Results
| Case | Wear OS watch | Galaxy Watch | Evidence (file) |
| W-1 arrives | pass/fail (s) | pass/fail (s) | |
| W-2 buttons + words (list as shown) | | | |
| W-3 button 1 takes effect on Desk | | | |
| W-4 button 2 (Not now) takes effect on Desk | | | |
| W-5 undo | observed | observed | |
| W-6 answered elsewhere: watch shows "…" | | | |
| W-7 disconnected → reconnect | | | |
| W-8 watch on Wi-Fi only (optional) | | | |
| W-9 passkey item | | | |
| W-10 switch off → confirm page | | | |
| W-11 trusted tool install (optional) | | | |

## Words checked
Each word shown → source (GW2-01 s4 term / board id / C2 word table) → match yes/no.

## Gaps against GW2-01-SPEC 5.10 (W3, W4, W6) and the phone-and-watch board
G1…G9 confirmed / not seen, plus anything new. Each is also posted in the card thread.

## GW2-01-SPEC s9
"Notification buttons from the Android web app on a real Wear OS watch": verified / not verified, because …
```

**Rule for s9:** "verified" when W-1 to W-4 pass on **both** watches. Wording or layout gaps (G1 to G9) do not block "verified": they go in the thread. If one watch passes and the other fails, write "verified for <model> only" and describe the failure in the thread. Updating the s9 line in GW2-01-SPEC is a docs change for the BA at finalize, not for this card.

## 6. Assumptions about GWP-260 (C2), checked against the landed code

1. **Revised.** Routine questions and option-less approvals get answer buttons in direct mode plus `Not now`; passkey items get `Review` + `Not now`; the service worker caps buttons at `min(3, Notification.maxActions || 2)`, keeping `Not now` last. Two differences from the original assumption: (a) `Not now` is added only when "Answer from notifications" is on; with it off, the answers open the confirm page and there is no `Not now` (W-10). (b) A routine tool install (kind `tool`) gets **no** buttons, because `quickActionsOf` covers only questions and approvals (G9, W-11).
2. Holds. A tap applies through the service worker on the phone (`POST /api/m/desk/<token>/direct`) with no page opened, then replaces the notification (same tag) with `Approved` / `Rejected` / `Answered: <label>`, `<agent> carries on`, and an `Undo · 30 s` action.
3. Holds. The failed states are follow-up notifications with the words in section 2.1 item 7.
4. Holds. The heading in Settings > Notifications is "Answer from notifications" and the switch is "Routine decisions". It is on by default once a push subscription labelled Android, iPhone or iPad exists.
5. Holds. Answers are held 30 s and delivered by a 5-second worker, so Desk checks wait at least 35 s. Audit entries use `DeskNotificationActionTaken` with `applied`, `undone`, `delivered`, `refused` or `not_now`, `channel: notification` and the device label.
6. Holds, and more strongly than assumed: C2's code uses C1's level rules, so a deployed C2 always has C1.

## 7. Acceptance criteria → design

| AC | Covered by |
|---|---|
| Note names phone, Android, Chrome, both watches and OS, env/org | 4.1, template "Devices" header |
| Wear OS: pass/fail for arrival, buttons + wording, each action on the Desk, with evidence | W-1, W-2, W-3, W-4; 2.2 on what "s4 wording" means |
| Same for Galaxy Watch | same cases, second column |
| Every setting, with on-screen wording | 4.4 |
| Already-answered and disconnected behaviour | W-6, W-7 (W-8 optional) |
| Gaps in the thread; s9 verdict in the note | 2.3 G1 to G9, template sections, rule in section 5 |
| No code changed | section 3: the Build stage produces only the note (docs) and attachments |

## 8. Risks

- **No devices or nobody to hold them.** Agents cannot run this. If the owner cannot run the session, the card stays open with a thread note. It is not passed with emulators.
- **Stale service worker** on the phone makes the watch look broken (buttons open pages). Precondition 4.1 step 5.
- **The phone is in use** during the test, so mirroring is suppressed and the test looks like a fail. Keep the phone locked.
- **The token expires (15 min)** during long disconnection tests. Raise fresh items and keep W-7 at about 1 minute.
- **The actor is not notified**: raise items from the agent, never from the test user.
- **The card's own example (a tool approval, wt-03) has no buttons** in the landed code (G9). Use Q and A for the pass/fail cases, not a tool install.
