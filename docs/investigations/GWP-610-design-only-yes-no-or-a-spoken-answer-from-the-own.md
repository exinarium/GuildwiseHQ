# GWP-610: Yes, no or a spoken answer from the owner's own watch, without a native app

Date: 2026-12-24, revised 2026-12-25 against the landed GWP-606 and GWP-608 (section 10). Status: **design only, waiting for the owner's approval.** This card adds no code. The build is a later card (section 11).

Related: GWP-606 (the owner's-word path), GWP-607 (every waiting item has complete choices and its buttons), GWP-608 (notifications you can read on a watch), GWP-609 (Ada handles the Desk in conversation). Boards: the approved `GW2-boards-5-phone-and-watch` (its text is in `docs/design/v2/GW2-02-SCREENS.md`, sections "Phone and watch setup" d-01..d-03, s-08-devices and "Watch" wt-01..wt-06). Policy model: `docs/design/v2/GW2-06-ADA-POLICY-SCREENS.md`.

**What changed in the revision (2026-12-25).** GWP-606 landed with an executor that runs only inside the owner's own chat turn with Ada, and it accepts only a message typed in the owner's browser session. A server-written watch message cannot pass it, and its design (section 4.5) leaves any other source to a later card. So a watch answer is now **the owner's own direct answer** (like a notification button today), recorded with the device `watch`, the words, the prompt and the device key. Ada does not carry it out and it writes no `owner_word_decisions` row. It shares the owner's-word path's trace on the item and card thread, its refusal wording and its "never from outside text" rule (section 6). GWP-608 landed with `deskPushText` / `deskNoticeText`. Card approvals, design approvals included, are pushed under `owner_approvals:approval:<cardId>`, not `desk_blocking:<itemId>`, so a prompt looks up the push by the item's own category and subject. A design approval (`approval_step`) has no notification buttons (`NO_QUICK_ACTION`), so the watch gets its own choice list for it and decides it through the card approval command, as GWP-606 does.

## 1. The question

How can the owner answer a waiting Desk item from an Apple Watch with yes, no or a short spoken sentence? The watch has no Guildwise app, and the answer must:

- start from the notification the owner can read on the watch (GWP-608);
- use a sign-in that belongs to that one device. The design must say how it is issued, what it may do, when it expires, how it is revoked and what happens when the watch is lost;
- decide only what such a device may decide. The passkey-only list never counts;
- be recorded as the owner's decision and fit the owner's-word path (GWP-606), together with the device, the words and the notification it answered;
- hold up against a stolen or shared watch, a replayed answer, a forged request and a misheard spoken answer.

## 2. What exists today (read in the code)

| Piece | Where | What it does | What it means for the watch |
| --- | --- | --- | --- |
| Pairing a phone by code | `apps/server/src/commands/device-pairing.ts` `createPairing`, `pairOptions`, `completePairing`, `pairingOfToken` | A signed-in computer makes a single-use code (32 random bytes in the URL fragment, only the hash stored, 5 minutes, one open code per person). The phone makes a **sign-in passkey with user verification**, the code is spent atomically and the phone gets a `passkey` session. | A watch Shortcut cannot run WebAuthn, so it cannot make or use a passkey. The code pattern (random secret, hash only, short life, spent once, one open per person) is what we reuse. |
| Passkey sign-in | same file, `passkeySignInOptions`, `passkeySignIn` (`PASSKEY_SIGN_IN_TTL_MS` 3 min, single-use challenge, UV required) | Starts a `passkey` session on a paired phone. | The phone's passkey (with UV) is the **proof of presence that authorises issuing** a watch key. |
| What a device may decide | `deviceDecideRule` in `device-pairing.ts`, `PushDevice.mayDecide` in `packages/shared/src/api/push.ts` | `everything` only for a computer with an approval passkey. Every other device: the wrist policy, `routine` or `nothing`. For display only: the server re-checks every answer. | The watch is a wrist device: at most `routine`. |
| Wrist policy | `apps/server/src/push/answer-setting.ts` `answerSettingFor` | "Answer from notifications" on or off. Off means the wrist policy is `nothing`. | The watch key obeys the same switch. |
| Item level | `packages/shared/src/desk/levels.ts` `deskLevelOf`, `STEP_UP_APPROVALS` | The server works out `routine` or `passkey` from its own row. It fails safe: anything unknown is `passkey`. Routine means a question, a plan approval (including a **design approval**: `approval_step` with `data.design`), a tool from the trusted list, a retry, or a notice. Passkey means a merge (including `finalize_failed`, `requirement_gap`, `large_merge`, `working_branch`), a release, a secret, a grant, spending or a deletion. Unchanged by GWP-606. | Answers from the watch are limited to `routine`. Nothing new needs classifying. |
| Notification buttons | `apps/server/src/push/desk-actions.ts` `quickActionsOf`, `directRefusal`, `isRoutine`, `needsStepUpToApprove`, `pushActionsFor`, `issueDeskActionToken` (15 min, single use, bound to person, item and action) | One-tap answers on routine items. `NO_QUICK_ACTION` (`manual_qa`, `approval_step`, `playbook_workstation`, `ceo_decision`) gets no buttons, so `directRefusal` returns `not_quick` for a design approval. | The watch uses the **same** level rule (`isRoutine`, `needsStepUpToApprove`) and the same choices for questions and approvals (`quickActionsOf`). A design approval gets its own two choices (section 7). |
| Held answer with Undo | `apps/server/src/push/direct-answers.ts` `applyDirectAnswer`, `undoDirectAnswer`, `deliverDuePendingAnswers`, `deliverOne`, table `desk_pending_answers` (`token_id` NOT NULL UNIQUE), `ANSWER_UNDO_WINDOW_MS` = 30 s | The answer waits 30 s and can be undone, then it is delivered as the person (`resolveDeskItem` / `answerDeskItem` under `withDecisionDevice('one_tap_link')`). Every outcome is audited (`DeskNotificationActionTaken`, with the device). `deliverOne` has no branch for `approval_step`. | The watch answer goes through the same hold, Undo and delivery, with a watch branch (section 6). |
| Decision device | `apps/server/src/desk/decision-device.ts` `withDecisionDevice`, `DeskDecisionDevice` in `packages/shared/src/events/desk.ts` | Already has the value **`watch`** ("on your watch" in `DESK_DEVICE_LABEL`). Today nothing sets it. | Delivery runs `withDecisionDevice('watch', …)`. |
| Owner's word (GWP-606, landed) | `apps/server/src/ceo/owner-word.ts` `carryOutOwnerWord(ctx, call: CeoCall, req)`, `presentDeskItems`; `packages/shared/src/desk/owner-word.ts` `ownerWordGate`; `OwnerWordMark` in `events/desk.ts` (threadId, messageId, turnId, carriedByAgentId all required); table `owner_word_decisions` (`carried_by_agent_id` NOT NULL); `ceo_turns.source` | Ada carries out one decision only inside a running owner turn of the browser session (`ownerTurnOf`). The message must be the owner's own, typed in their own thread with Ada (`ceo_turns.source = 'web_session'`, otherwise `api_message`), the item must have been listed in that conversation (`ada_desk_presentations`), and the words must name it and the choice. The decided item and card thread show "Decided by Sam via Ada" with the words and a link to the message. Its design (section 4.5) says another source, "for example the watch device of GWP-610", must be allowed explicitly by a later card. | The watch cannot use this executor: it has no Ada turn, no presentation and no browser message. A watch answer is the owner's own direct answer, not Ada's act (section 6). |
| Push words (GWP-608, landed) | `apps/server/src/push/watch-text.ts` `deskPushText` (title at most 40, body at most 160 characters, two sentences), `notifier.ts` `deskNoticeText(row)`, `deskPushInputOf`, `pushApproval` | One function builds every Desk notification. Decisions go out as category `desk_blocking`, subject = item id (tag `desk_blocking:<itemId>`). Card approvals, the design gate included, go out as `owner_approvals`, subject `approval:<cardId>`, with input built in `pushApproval` (kind `approval`, `cardTitle`, `stageId`). Every send is claimed in `push_deliveries (user_id, category, subject, state, sent_at)`. A new decision may wait for Ada's advice first (`push_advice_wait`). | The watch shows the same words from the same function. The prompt finds its push by the item's own category and subject (section 5.3). |
| Push | `apps/server/src/push/sender.ts` `sendToUser`, `kindOf`, `deviceLabel` | Web Push to the PWA. On an iPhone it mirrors to the Apple Watch, with no buttons (board d-02: "Apple Watch: shows each decision, a tap opens it on your iPhone. Buttons on the watch itself come later."). | **This card is that "later".** |
| Bearer paths | `apps/server/src/auth/origin-check.ts` | Machine paths that authenticate by Bearer key only (no cookie) are exempt from the Origin check. | The watch path is one more Bearer path, with its own prefix and its own token table. It is **not** `/api/v1` and not an API key. |

The approved board settles two points this design keeps:

1. s-08 and d-03: "**Never from the wrist: code merges, releases to your live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey.**"
2. s-08: the watch is listed as "No passkey · routine decisions only".

## 3. Options

### 3.1 How the answer leaves the watch

| Option | How | For | Against |
| --- | --- | --- | --- |
| **A. Apple Shortcut with a per-device key (recommended)** | A Guildwise Shortcut, installed once on the iPhone and synced to the watch. It is started from the watch face complication, the Shortcuts app or "Hey Siri, answer Guildwise". It calls a small watch API with a per-device key, shows the item, and offers its choices, "Speak an answer" and "Not now". | Uses only built-in Apple actions that run on the watch: get contents of URL, choose from menu, dictate text, show result. No app to install or sign. The server decides everything. | Tapping a notification cannot start a Shortcut, so the owner raises the wrist and taps the complication (one more step than a button). The key lives inside the Shortcut (see the threat model). |
| B. Web Push action buttons on the Apple Watch | As on Wear OS today. | No setup at all. | iOS web push shows no action buttons, and mirrored notifications on the watch have none. Not possible without a native app. |
| C. Reply by message or e-mail (iMessage or Mail dictation to an intake address) | The owner dictates a reply to a Guildwise address. | Works from any watch. | Mail intake is excluded by GWP-606 (requirement 1: "not … a webhook or e-mail intake"). Sender addresses can be forged. Slow. |
| D. A watch-sized web page (Safari on watchOS through a link) | The notification links to `/w/<token>`. | No Shortcut. | watchOS has no usable web view for a mirrored PWA notification, a link opens on the iPhone, and passkeys do not work in it. That is what the board already does ("tap to open on iPhone"). |

**Recommendation: A.** Wear OS and Galaxy Watch keep today's path (web push buttons mirrored from the phone, decided by the phone's session). This card adds nothing for them.

### 3.2 What the device signs in with

| Option | For | Against |
| --- | --- | --- |
| **K1. A per-device random key (bearer), issued from the phone after a passkey check (recommended)** | Works in a Shortcut. Only its hash is stored. Narrow scope, expiry, revoke. | Anyone holding the string can use it until it is revoked. Limited by scope, rate limits, the alarm, Undo and revoke (section 8). |
| K2. A passkey on the watch | Strongest. | watchOS Shortcuts cannot do WebAuthn. Not possible. |
| K3. Device-code flow (the Shortcut shows a code, the phone approves, the Shortcut fetches the key) | No copy and paste. | A Shortcut on the watch cannot keep a value between runs (watchOS has no file actions), so it would have to pair again every run. Could serve the first setup on the iPhone only. More work for little gain (rejected for v1, noted as a later improvement). |
| K4. A short-lived key renewed from the phone every day | Short exposure. | The owner would have to keep renewing. Defeats "answer from the wrist". |
| K5. An HMAC per request instead of sending the key | The key never travels. | Shortcuts has a hash action but no HMAC. A hash of key plus nonce is possible, but whether "Generate Hash" runs on watchOS is not verified, and it adds nothing against a stolen watch. Kept as a later option. |

**Recommendation: K1**, issued only by a session that just proved a passkey with user verification (section 5).

### 3.3 What the device may decide

| Option | Allows |
| --- | --- |
| **S1. Routine choices only (recommended)** | The choices of a waiting item that is routine level (`deskLevelOf` = `routine`, not step-up), for an item the owner may answer (`mayAct`), while the wrist policy is `routine`. Also "Not now" on any item. That includes **approving a design**: an `approval_step` with `data.design` is `plan`, which is routine. |
| S2. S1 plus "finish anyway" and merges into the working branch | The owner's-word list of GWP-606. **Against the approved board** ("never from the wrist: code merges"). These items are `merge` level, which means passkey. |
| S3. S1 plus "No" (reject) on passkey-level items too | Board: "Saying no never needs a passkey." But today `directRefusal` refuses every action on a passkey item from a notification, and a stolen watch could turn down every waiting release or merge. |
| S4. Nothing, read only ("Nothing: just tell me") | Already the wrist policy `nothing`. |

**Recommendation: S1**, and S4 when the owner turns answers from the wrist off. S2 is refused: the owner already approved "never from the wrist: code merges", and the watch is the device most likely to be lost. "Finish anyway" and merges into the working branch stay on the owner's-word path in the signed-in conversation (GWP-606/609). S3 is open question 3 (recommended: not in v1).

### 3.4 How a spoken answer becomes a decision

| Option | How | For | Against |
| --- | --- | --- | --- |
| **M1. Fixed matcher on the server, Ada not involved (recommended for v1)** | The dictated words are matched against the choices offered in that prompt only: yes or no words, the choice labels, "Ada's advice". Anything unclear gets one ask-back, then "Open on phone". | Same result every time, cannot be tricked by injected text, fast enough for a Shortcut, easy to test. | Takes no instructions ("approve but ask for smaller PRs"). |
| M2. Ada interprets the words (an LLM turn on the owner's-word path) | The words become an owner message to Ada, who carries it out through GWP-606. | Takes instructions. | Takes seconds to a minute, longer than a Shortcut should wait. The read-back has to come later as a push. Harder to make deterministic. **And GWP-606 as landed refuses any message not typed in the browser session**, so it also needs the GWP-606 follow-up below. |
| M3. M1, and an instruction goes to Ada as an owner message (later build) | M1 decides. Words that are not a choice are posted to the owner's Ada conversation and Ada answers by push. Any Desk decision she takes from them is still limited to the device scope (S1). | Best of both. | Needs GWP-609 and a GWP-606 follow-up that allows a `ceo_turns.source = 'watch'` turn under the S1 scope. |

**Recommendation: M1 in the first build, M3 as a follow-up card** once GWP-609 is in, together with the GWP-606 follow-up.

## 4. The flow on the watch (recommended design)

```
iPhone PWA push (GWP-608 text) ─mirrors─▶ Apple Watch shows:
   "GWP-123 design waits for your approval. Ada advises approve: it meets all criteria."
Owner taps the Guildwise complication (or "Hey Siri, answer Guildwise")
   Shortcut ─GET /api/watch/v1/next  (Authorization: Bearer gww_…)─▶ server
   ◀─ { prompt: { id, text (same words as the notification), choices[], spoken: true, more: 2 } }
   Shortcut "Choose from menu": [Approve (Ada's advice)] [Send back] [Speak an answer] [Not now]
      ├─ tap a choice    ─POST /api/watch/v1/answer { promptId, choiceId }─────────▶
      └─ Speak an answer → Dictate Text → POST { promptId, words: "<transcript>" }──▶
   ◀─ { readBack: "Approved GWP-123 design. Undo for 30 s.", undo: { token }, more: 2 }
      or { askBack: { promptId: <new>, text: "Approve or send back GWP-123?", choices[] } }
      or { refused: "Needs your passkey: open it on your phone." }
   Shortcut "Show result" + menu [Undo] [Next (2)] [Done]   (board wt-04)
```

- `next` returns the most urgent waiting item the owner may answer, in Desk order (the GWP-609 "what needs me?" order once it lands; until then the Desk's waiting order). It may be:
  - a **routine** item, with its choices (recommended choice first, as in `quickActionsOf`);
  - a **passkey** item, as text only ("Needs your passkey: open it on your phone", board wt-05). The only choice is "Not now".
  - nothing waiting: "All clear" (wt-06).
- Each prompt the server hands out is a row (`watch_prompts`, section 5.3). It records what was shown and which notification it matches, and it can be answered **once**.
- Words on the watch come from GWP-608's `deskPushText`: for a Desk decision through `deskNoticeText(row)` (as `decisionNotice` sends it), for a card approval with the same input `pushApproval` builds (kind `approval`, subkind `approval_step`, card ref and title, `stageId`, Ada's advice). The build extracts that input into one helper used by both `pushApproval` and `next`, so they cannot drift. The watch shows exactly what the notification said, so "the notification it answered" is the same text.
- "Not now" closes the prompt and changes nothing (`notNow` audit with the watch device). It is offered on every item.
- Undo goes through `undoDirectAnswer` (30 s), using an undo token returned only in the response, as today.
- "Next (2)": the Shortcut loops back to `next`, so the owner can go through several items in one session. **Each answer covers exactly one item** (no "yes to all" from the wrist).

### 4.1 Setup (once, on the iPhone)

1. Settings > Phones and watches > **Add Apple Watch answers** (new row under s-08, on the phone; the computer shows "Do this on your iPhone" with the pairing QR from d-01 if the phone is not paired yet).
2. "Confirm it's you": a passkey assertion with user verification on the paired phone, using the existing sign-in passkey, a challenge bound to the purpose `watch-key-issue`. On a computer with an approval passkey the same works. A password-only session cannot issue (no proof of a device in hand).
3. The server makes the key and shows it **once**: button "Install the Guildwise Shortcut" (an iCloud link to a public Shortcut that contains **no secret**) and "Copy watch key". On import, the Shortcut asks two questions: "Your Guildwise address" (prefilled with `publicOrigin`) and "Watch key" (paste).
4. The page waits for the first call from the key ("Waiting for your watch… Run the Shortcut once on your watch"), then shows "Sam's Apple Watch is connected · routine decisions only".
5. Setup reminds the owner to keep a passcode and wrist detection on the watch. The server cannot check this, so it is advice, not a guarantee.

## 5. The per-device sign-in

### 5.1 Issue

- `POST /api/devices/watch-keys` (cookie session, same-origin), body `{ label, orgId, challengeId, assertion }`.
- Required:
  - the session's user is active, not an operator (`assertNotOperator`) and not a demo session;
  - a fresh WebAuthn assertion with user verification over a single-use challenge (`watch-key-issue`, 3 minutes, the same pattern as `passkeySignInOptions` and `issueDeskPasskeyChallenge`), made by one of the user's own sign-in or approval passkeys;
  - the user may answer Desk items in `orgId`.
- The key is `gww_` plus 32 random bytes in base64url (`randomToken(32)`). Only `sha256Hex(key)` is stored. At most **one active Shortcut key per person per organization**: issuing a new one revokes the old one (like `createPairing` ending open codes).
- Audit `WatchKeyIssued { userId, orgId, keyId, label, passkeyId }`, plus a push to the person's other devices: "Watch answers were turned on for Sam's Apple Watch. Not you? Remove it in Settings."

### 5.2 Scope (what a request with the key can reach)

- Only `/api/watch/v1/*`: `GET next`, `POST answer`, `POST undo/:token`, `POST not-now`. Every other path ignores the header. The key is never an API key (separate table, separate prefix, never accepted on `/api/v1`, the public Ada API or webhooks).
- The prefix goes on the bearer list in `origin-check.ts`. No CORS headers, so no web page can call it with a stolen key from a browser.
- One organization (the one chosen at issue), one person, items that person may answer (`mayAct`).
- Decides only under rule S1 (section 7). Never reads card bodies, threads, files or settings: a prompt carries only the GWP-608 text and the choice labels.
- It never writes into Ada's conversation and never starts an Ada turn (v1). Nothing the watch sends can reach `carryOutOwnerWord`.

### 5.3 Data model (new tables; the build card writes the migration)

```sql
CREATE TABLE device_keys (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  kind text NOT NULL CHECK (kind IN ('watch_shortcut')),
  label text NOT NULL,                       -- "Sam's Apple Watch"
  key_hash text NOT NULL UNIQUE,             -- sha256 of the key; the key is never stored
  issued_with_passkey_id uuid NOT NULL,      -- the passkey that authorised it
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,           -- absolute expiry
  last_used_at timestamptz,
  first_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text                        -- owner | replaced | expired | alarm | passkey_removed | offboarded | sign_out_all
);
CREATE UNIQUE INDEX device_keys_one_active ON device_keys(user_id, org_id, kind) WHERE revoked_at IS NULL;

CREATE TABLE watch_prompts (
  id uuid PRIMARY KEY,
  device_key_id uuid NOT NULL REFERENCES device_keys(id),
  user_id uuid NOT NULL, org_id uuid NOT NULL,
  desk_item_id uuid NOT NULL,
  item_version text NOT NULL,                -- hash of the item's status, options, recommendation and card head when shown
  shown_title text NOT NULL, shown_body text NOT NULL,   -- the GWP-608 words, verbatim
  choices jsonb NOT NULL,                    -- [{id, label, recommended}] as offered
  push_category text, push_subject text,     -- the push this item raises: desk_blocking/<itemId>, or owner_approvals/approval:<cardId>
  push_sent_at timestamptz,                  -- push_deliveries.sent_at for (user, category, subject) at issue time (null: none was sent)
  ask_back_of uuid REFERENCES watch_prompts(id),         -- set on the one ask-back
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,           -- created + 5 min
  used_at timestamptz,
  outcome text                               -- answered | not_now | asked_back | refused
);
```

`desk_pending_answers` gets three nullable columns: `device_key_id`, `prompt_id` and `words` (verbatim, at most 500 characters). For a watch row, `token_id` holds the prompt id (unique per prompt, so the existing `UNIQUE` holds; no desk action token is issued). Delivery of a row with `device_key_id` runs `withDecisionDevice('watch', …)` instead of `one_tap_link` (section 6).

### 5.4 Expiry

- **Absolute: 30 days** from issue. **Idle: 14 days** without a call, then the key expires.
- Seven days before the absolute end, a push to the phone: "Watch answers end on 23 Jan. Renew?" Renewing on the phone needs the same passkey check and moves `expires_at` 30 days on. The key string stays the same, so the Shortcut need not change.
- When it expires, the watch shows: "Watch answers ended. Renew them on your phone." No decisions are possible.

### 5.5 See and revoke

- s-08 "Phones and watches" lists the key as its own row: "Sam's Apple Watch · Shortcut · routine decisions only · last used today 14:32 · ends 23 Jan", with **Remove** (and **Renew**).
- Removing needs no passkey (saying no never needs one, rule G6). It takes effect on the next request, because every request reads `revoked_at`.
- Removing also marks the key's open `watch_prompts` as used and settles its held answers as `failed` (`revoked`) **within the undo window**: a held answer from a removed watch is not delivered.
- Automatic revocation:
  - the person's passkey that issued it is removed (`revokeDevicePasskey`, `revokeUserPasskeys`);
  - "sign out everywhere" or a password reset;
  - offboarding (`governance/offboarding.ts` already settles `desk_pending_answers`; it must also revoke `device_keys`);
  - the person loses the right to answer in the organization (checked per request anyway);
  - the alarm (section 8.1).

### 5.6 Lost watch

1. Remove it from any signed-in device (phone or computer, no passkey needed). Setup and the "turned on" push both say where.
2. Until it is removed, the thief has: routine choices only, a single answer per prompt, at most 20 answers an hour, each answer held 30 s with Undo and pushed to the phone, and the alarm (section 8.1).
3. The key is also inside the same Shortcut on the owner's other Apple devices (iCloud sync). Removing the key covers all of them at once.

## 6. How an answer is recorded as the owner's, and how it fits the owner's-word path

The landed GWP-606 decides that "the owner's word" means a message the owner typed in their own browser conversation with Ada, which Ada then carries out (`carryOutOwnerWord`, only inside that owner turn). A watch answer is not that: the owner decides it themselves, with no Ada turn in between, exactly like a notification button today. So the watch answer is recorded as **the owner's own direct answer**, with its device and words, and it keeps every rule of the owner's-word path that applies to it:

| Owner's-word rule (GWP-606) | On the watch |
| --- | --- |
| Only the signed-in owner counts, never quoted text, a card, an agent or an API key. | Only a request with the owner's own active device key, issued after their passkey. Item text is shown as data and never parsed for a decision. No agent, card or API key can reach `/api/watch/v1`. |
| The words name the item and the choice. | The prompt is bound to one item and the words are matched only against its choices (section 8.2). |
| The passkey-only list never counts. | The watch checks the item level and is stricter: it also refuses the merges GWP-606 allows on the owner's word (section 7). |
| The decision is recorded with the words and the message it came from, in the same transaction. | Recorded with the words, the prompt (the notification it answered) and the device key, in the delivery transaction. |
| The decided item and the card thread show who decided and the words, with a link. | Same line shape, with "from your watch" instead of "via Ada" (step 5). |

Steps:

1. On `POST /api/watch/v1/answer` the server verifies the key, the prompt (owned by this key, not used, not expired, item version unchanged) and the scope (section 7).
2. In one transaction it:
   - spends the prompt (`used_at`; one row per prompt, so a second request finds it spent);
   - inserts the held answer: `desk_pending_answers` with `user_id` = the key's owner, `device_key_id`, `prompt_id`, `token_id` = prompt id, `action`, `answer_label`, `device_label` = the key label, and `words` **verbatim** (the transcript for speech, or for a tap the choice label written as `[tapped] Approve`). Nothing from the request body other than the words and the choice is stored;
   - writes the audit `DeskNotificationActionTaken { channel: 'watch', deviceId: keyId, deviceLabel, promptId, pendingId, words }`.
3. After 30 s, `deliverOne` (server code, no model) re-checks the user, the key (still active), the item (still open, still routine) and then runs, under `withDecisionDevice('watch', …)`:
   - a question option: `answerDeskItem` (as today);
   - an approval: `resolveDeskItem` approved or rejected (as today);
   - a design approval (`approval_step` with `data.design`): the card approval command as the owner (`approved` or `sent_back`), the same command GWP-606 uses through `decideStepOnOwnersWord`, without an owner's-word mark. The level is re-checked first, so a non-design approval step (a merge) is never reached.
   In each case the resolution event carries an additive optional mark `watch: { deviceKeyId, deviceLabel, promptId, words }` (next to GWP-606's optional `ownerWord` mark on `DeskItemResolved` / the answer event), and the delivered state is written inside the same transaction (`withinTx`, as today).
4. The record then holds:
   - owner user id, the words verbatim, the time, the device `watch`, the key id and label;
   - the Desk item and card ref, the choice taken;
   - the prompt id and through it the shown notification text (`shown_title`, `shown_body`) and the push it matches (`push_category`, `push_subject`, `push_sent_at`).
   No `owner_word_decisions` row is written: that table records what Ada carried out (`carried_by_agent_id` is required), and Ada carried out nothing here.
5. On the card thread and the resolved item (`queries/desk.ts`, `DeskHistory.tsx`, next to the GWP-606 "via Ada" line): **'Decided by Sam from your watch: "yes" (Approve)'**, with the device label and a link to the prompt record, which shows the notification text.
6. The trace runs: Desk item → resolution event (`watch` mark, device `watch`) → held answer (words, prompt) → prompt (notification text, the push it matches) → device key (who issued it, with which passkey, when).

**A later GWP-606 follow-up** (needed only for M3): allow a server-written `ceo_turns.source = 'watch'` turn as the owner's word, bound to an active device key and limited to S1, without loosening any other source. GWP-606's own design (section 4.5) already reserves this for "a later card". Until then, nothing from the watch reaches Ada.

## 7. What a watch may and may not decide

**May** (all must hold, all checked on the server from its own rows at answer time and again at delivery):

1. The key is active (not revoked, not expired, not idle-expired). The user is active and may answer the item in the key's organization (`mayAct`).
2. The wrist policy is `routine` (answers from notifications on).
3. The item is open and **routine level**: `isRoutine(item)` and not `needsStepUpToApprove(item, action)` (`deskLevelOf` = `routine`, not `STEP_UP_APPROVALS`).
4. The choice is one of the prompt's choices and still one of the item's **watch choices** (unchanged item version). The watch choices are `quickActionsOf(item)` (questions and approvals, the recommended first), and for a design approval (`approval_step` with `data.design`, level `plan`) the two choices **Approve** and **Send back**. Every other `NO_QUICK_ACTION` item (`manual_qa`, `playbook_workstation`, `ceo_decision`, and an `approval_step` that is not at the design gate) has no watch choices: it is shown text-only with "Open on phone". Notification buttons are unchanged (`NO_QUICK_ACTION` stays as it is for push).
5. Not over the rate limit (section 8.1).

In plain words: answer a team question with one of its choices, approve or reject a plan or **approve or send back a design**, install a tool from the trusted list, a retry, mark a notice read. And **"Not now" on anything**.

**May never**, whatever the policy, the owner's-word list or a hand-over to Ada says:

- **production releases** and anything release level (`release`);
- **secrets**, keys and sign-ins (`secret_access`);
- **spending**: budgets, size exceptions, provider caps (`spending`);
- **deletion** (`deletion`);
- **members** and their roles, and new access for an agent or a computer (`grant`, step-up approvals);
- **Ada's rights and limits** (policy, hand-overs, settings: no Desk item exists for these and the watch API has no such call);
- **merges**, including "finish anyway" (`finalize_failed`, `requirement_gap`), large merges, the working-branch question (`merge`) and an approval step at a merge stage. GWP-606 allows some of these on the owner's word in the signed-in conversation (`OWNER_WORD_MAY_APPROVE_BOUND_MERGES`), but not from the wrist (approved board). The watch does not use `ownerWordGate`.
- an item the table does not know (`unlisted`, `unreadable`): it fails safe.
- several items with one answer.

The passkey-only list stays passkey-only because the watch path tests the **item level**, which the server works out from the row and which fails safe. The owner's-word list is not used here. A refusal reads "Needs your passkey: open it on your phone." and links to the item (the same wording and link as GWP-606's `ownerWordPasskeyText` / `ownerWordItemLink`).

## 8. Threat model

| Threat | What an attacker gets | Defence |
| --- | --- | --- |
| **Stolen or lost watch (unlocked)** | Can run the Shortcut while the watch is unlocked. With passcode and wrist detection on, it locks when taken off. | Scope S1 only. One item per answer. 30 s Undo with a push to the phone for every answer ("Answered from your watch: Approved GWP-123 design. Undo"). Rate limit and alarm. Remove from any device. The 14-day idle expiry and 30-day absolute expiry bound a forgotten key. |
| **Shared watch** (a partner wears it, or a family member runs Siri) | As above. | Same. Setup tells the owner the watch must be personal. The "turned on" push names the watch. Siri runs a Shortcut only on an unlocked watch on the wrist. |
| **Key copied out of the Shortcut** (an iCloud-synced Mac or iPad, a shared Shortcut link, the clipboard) | Full key, from anywhere. | Same scope limits. Answers to import questions are left out when a Shortcut is shared (Apple's behaviour; the build checks it on a current iOS). The key is never in a URL, only in a header. Server logs redact `Authorization`. The "Copy watch key" page clears after one minute and warns about Universal Clipboard. Revoke covers all copies. **Remaining risk, said plainly:** whoever holds the string is treated as the watch. |
| **Replay of an answer** (a captured request sent again) | Nothing. | Each answer cites a `promptId`. The prompt is spent in the same transaction, atomically (`UPDATE … WHERE used_at IS NULL AND expires_at > now`), and lives 5 minutes. A replay is refused `used`. A retry of the **same** request (same prompt, same choice or words) after a network drop returns the original read-back, so the Shortcut is idempotent and never decides twice. The held answer's `token_id` = prompt id is unique as a second guard. TLS only (no HTTP origin). |
| **Prompt for one item used to answer another** | Nothing. | The prompt is bound to one item, one key and one item version. A changed item (new options, new recommendation, new card head, already answered) means `stale`, and the watch fetches again. |
| **Forged request from another device without the key** | Nothing. | 401. Five failed key checks from one address within 10 minutes means a 15-minute block (the same pattern as `login-guard.ts`). The key is 256 bits, compared only by hash lookup. |
| **Forged "the owner says yes" in a card, comment, API message, or in the item title read aloud on the watch** | Nothing. | The watch path decides only from what the owner tapped or dictated, matched against the prompt's choices. Item text is shown as data, never parsed for a decision. Nothing from the watch enters Ada's conversation in v1, so no watch text can become the owner's word for Ada either; GWP-606's refusal of quoted, agent, API-key and non-browser text stays as it is. An answer citing another card ref than the prompt's item is asked back. |
| **The key used as an API key, or the API key as a watch key** | Nothing. | Separate tables and prefixes. `/api/v1` ignores `gww_` keys. The watch prefix ignores `aom_` API keys and cookies. Operator users can never hold a watch key. |
| **Misheard spoken answer** | A wrong routine decision. | Section 8.2. The owner sees the transcript before it is sent (Dictate Text shows it). The read-back names what was done and what was heard. 30 s Undo. Routine items only, so the worst case is a reversible answer. |
| **Ada misled** | n/a in v1. | The matcher (M1) is plain code, not a model, and Ada is not involved. In M3, Ada's actions from a watch message are still limited to S1 by the executor, not by the prompt. |
| **Notification shows stale text** | Owner answers an old question. | The prompt carries `item_version`. If the item changed after the push, `next` shows today's words, which are what the owner answers. |

### 8.1 Rate limit and alarm

- At most **20 answers an hour** and **60 a day** per key; over that, refused with "Too many answers from your watch: open the Desk." (open question 4).
- **Alarm.** Any of these revokes the key at once (`revoked_reason = 'alarm'`) and pushes to the phone and computer: "Sam's Apple Watch was turned off for answers: <reason>. Turn it on again from your phone."
  - 5 refused answers in a row (scope, stale, used);
  - a call from a new network and a new user-agent family within 10 minutes of a call from another country (the existing sign-in notice signal, `ua-family.ts` and `address-policy.ts`, if available; otherwise left out).

### 8.2 Spoken answers: when Ada asks back

The matcher (server, `apps/server/src/watch/match.ts`) works on the prompt's choices only. "Ada asks back" here is the server's fixed ask-back in Ada's voice; no model runs.

1. Normalise: lower case, strip punctuation, collapse spaces. If longer than 120 characters: ask back ("I could not tell which answer you meant.").
2. **Yes words** ("yes", "yeah", "yep", "ok", "okay", "sure", "go ahead", "do it", "approve", "agreed", "as Ada says", "take Ada's advice") map to Ada's recommended choice when the item has one. With no recommendation, "yes" maps to Approve on an approval or a design approval, and asks back on a question.
3. **No words** ("no", "nope", "reject", "send back", "don't", "decline") map to Reject on an approval and Send back on a design approval. On a question, "no" maps to the single option whose label is a no ("Never refund") only if exactly one is. Otherwise ask back.
4. **Not now words** ("not now", "later", "wait", "skip") map to Not now.
5. A choice label said exactly, or with at least 80 % of its words present, maps to that choice, but only if **exactly one** choice matches.
6. **Ask back** when:
   - both yes and no words are present ("no, approve it", "yes, don't");
   - two choices match;
   - the words name another card ref;
   - nothing matches;
   - the words are empty.
   There is one ask-back per item: a new prompt with `ask_back_of` set, the text "Did you mean Approve or Send back for GWP-123?" and buttons only (no speech). A second unclear answer gets "Open on your phone to decide" and changes nothing.
7. The read-back is one line: **'Approved GWP-123 design (you said "yes, go ahead"). Undo for 30 s.'** Words are stored verbatim (section 6), never the normalised form.

## 9. API (shared types in `packages/shared/src/api/watch.ts`)

```ts
export const WatchChoiceSchema = z.object({ id: z.string().max(60), label: z.string().max(40), recommended: z.boolean() });
export const WatchPromptSchema = z.object({
  promptId: z.uuid(),
  title: z.string().max(PUSH_TITLE_MAX), body: z.string().max(PUSH_BODY_MAX),   // GWP-608 words (40 / 160)
  level: z.enum(['routine', 'passkey']),
  choices: z.array(WatchChoiceSchema).max(4),                       // empty for a passkey or text-only item
  spoken: z.boolean(),                                              // "Speak an answer" offered
  more: z.number().int().nonnegative(),                             // further waiting items
});
export const WatchNextResponseSchema = z.object({ prompt: WatchPromptSchema.nullable(), allClear: z.boolean() });
export const WatchAnswerRequestSchema = z.union([
  z.object({ promptId: z.uuid(), choiceId: z.string().max(60) }),
  z.object({ promptId: z.uuid(), words: z.string().min(1).max(500) }),
  z.object({ promptId: z.uuid(), notNow: z.literal(true) }),
]);
export const WatchAnswerResponseSchema = z.union([
  z.object({ kind: z.literal('done'), readBack: z.string().max(160), undoToken: z.string(), undoUntil: z.iso.datetime(), more: z.number().int() }),
  z.object({ kind: z.literal('ask_back'), prompt: WatchPromptSchema }),
  z.object({ kind: z.literal('refused'), reason: z.enum(WATCH_REFUSALS), text: z.string().max(160) }),
]);
export const WATCH_REFUSALS = ['passkey_level', 'wrist_nothing', 'stale', 'used', 'expired', 'rate_limited',
  'not_allowed', 'already_answered', 'unclear', 'not_on_watch'] as const;   // not_on_watch: no watch choices (text-only item)
// device list: PushDevicesSchema gains watchKeys: [{ id, label, kind:'watch_shortcut', createdAt, lastUsedAt, expiresAt, mayDecide }]
```

Server modules (build card):

- `apps/server/src/watch/keys.ts`: issue, renew, revoke, `authenticateWatchKey`.
- `apps/server/src/watch/prompts.ts`: `next`, prompt rows, the item version hash, `watchChoicesOf(item)` (section 7 rule 4), the push lookup by category and subject.
- `apps/server/src/watch/match.ts`: the matcher.
- `apps/server/src/watch/answer.ts`: the transaction in section 6 step 2. It reuses `isRoutine`, `needsStepUpToApprove`, `quickActionsOf`, `mayAct`, `labelOf`, the `desk_pending_answers` hold, `undoDirectAnswer` and `notNow` from `push/`.
- `apps/server/src/routes/watch.ts`: the routes.

Edits to existing files:

- `origin-check.ts`: add the prefix.
- `push/notifier.ts`: move the approval input of `pushApproval` into one exported helper (for example `approvalPushInput`), used by `pushApproval` and `watch/prompts.ts`; no wording change.
- `push/direct-answers.ts` `deliverOne`: for a row with `device_key_id`, check the key is still active, run under `withDecisionDevice('watch', …)`, pass the `watch` mark, and add the design-approval branch (card approval command as the owner). Rows without a key behave exactly as today.
- `commands/desk.ts`, `commands/approval.ts`: accept the optional `watch` mark next to `ownerWord` and put it on the resolution event.
- `packages/shared/src/events/desk.ts`: optional `WatchAnswerMark` on `DeskItemResolved` and the answer event (additive).
- `queries/desk.ts`, `apps/web/src/pages/desk/DeskHistory.tsx`, `words.ts`: the "from your watch" line next to the "via Ada" line.
- `device-pairing.ts` `revokeDevicePasskey`: revoke keys issued with that passkey.
- `offboarding.ts`: revoke keys.
- `routes/push.ts` device list: include `watchKeys`.

Web:

- Settings > Phones and watches: an "Add Apple Watch answers" sheet with passkey, "Install Shortcut" and "Copy key", plus the row with Remove and Renew.
- The resolved-item text "from your watch".

Shortcut: one public `.shortcut`, kept in `docs/watch/` with a step list. The build publishes it on iCloud from the owner's Apple account (an owner step, open question 5).

## 10. Assumptions about the dependencies, checked against the landed code (2026-12-25)

| # | Assumption | Dependency | Result in the landed code | What the design does now |
| --- | --- | --- | --- | --- |
| 1 | GWP-606 provides a server-side executor that checks an owner message by id and records words, message id, item and choice. | GWP-606 | **Did not hold.** `carryOutOwnerWord(ctx, call: CeoCall, req)` exists, but only inside a running owner turn of Ada (`ownerTurnOf`), on an item Ada listed in that conversation (`ada_desk_presentations`), and its record (`owner_word_decisions`, `OwnerWordMark`) requires a thread, message, turn and the carrying agent. | Delivery keeps today's direct-answer path with device `watch` and writes the watch fields itself (section 6), as this row's fallback said. There is one record writer per path: Ada's decisions in `owner_word_decisions`, the owner's direct answers (buttons and watch) in the held answer and the resolution event. |
| 2 | GWP-606's message check can accept a server-written owner message with channel `watch` bound to an active device key, without loosening other sources. | GWP-606 | **Did not hold.** A message counts only if `ceo_turns.source = 'web_session'` (otherwise `api_message`). The GWP-606 design (section 4.5) says another source, "for example the watch device of GWP-610", needs a later card. | A watch answer is a direct owner answer (like a notification button), recorded with device `watch`, the words, the prompt and the key. A GWP-606 follow-up is proposed only for M3 (section 11, later card a). |
| 3 | Owner messages (`ceo_turns` or GWP-606's table) can carry channel, deviceKeyId and promptId. | GWP-606 | Holds: `ceo_turns.source` exists for the channel, and `thread_messages.data` (jsonb) can carry the key and prompt. | Not used in v1 (no owner message is written); the M3 follow-up uses it. |
| 4 | The watch scope uses the item level table, not GWP-606's owner's-word list, so design approval stays routine and merges and "finish anyway" stay passkey. | GWP-606 | Holds: `levels.ts` is unchanged by GWP-606, a design approval is still `plan` (routine), and GWP-606 uses its own `ownerWordGate`. Correction found on the way: `approval_step` is in `NO_QUICK_ACTION`, so `quickActionsOf` / `directRefusal` give a design approval no choices. | The watch keeps the level table and gets its own choices for a design approval, decided through the card approval command (section 7 rule 4, section 6 step 3). |
| 5 | GWP-608 exposes one server function that builds the title (40) and body (160) from item data, reusable by `next`. | GWP-608 | Holds: `deskPushText` (`push/watch-text.ts`) with `deskNoticeText(row)` for decisions. A card approval's input is built inside `pushApproval`. | `next` uses `deskNoticeText` for decisions and the same approval input as `pushApproval`, moved into one helper (section 4, section 9). |
| 6 | GWP-608 keeps the push tag `desk_blocking:<itemId>` and `push_deliveries`, so a prompt can record which push it matches. | GWP-608 | **Partly did not hold.** Decisions keep `desk_blocking` / subject = item id and `push_deliveries`. Card approvals, the design gate included, are pushed as `owner_approvals` / `approval:<cardId>`, and `approval_step` items never raise a `desk_blocking` push. | The prompt stores `push_category` and `push_subject` for the item's own push and looks `push_sent_at` up by them (section 5.3). |
| 7 | GWP-607 makes every waiting question have complete choices and a recommendation, so a watch prompt never needs free text. | GWP-607 (same group, landed) | Not re-checked here; it was not a declared dependency. | Unchanged: an item without choices is shown text-only with "Open on phone". |
| 8 | GWP-609 gives the "what needs me?" order. | GWP-609 | Not landed yet. | Unchanged: until then, `next` uses the Desk's waiting order. |

## 11. Proposed build card (after approval)

**Title:** Answer routine Desk items from an Apple Watch with a Shortcut and a per-device key.

**Scope:** sections 4 to 9 with options A, K1, S1 and M1. Server, shared and web only. One public Shortcut file and its setup notes. Wear OS is unchanged. Ada and the owner's-word executor are not touched.

**Depends on:** GWP-606 and GWP-608 (both landed). GWP-607 landed.

**Tests the build card must have** (server unit and integration on the test database; one E2E spec for the settings sheet):

1. Scope refusal: a key answering a `merge`, `release`, `secret_access`, `spending`, `deletion`, `grant`, `step_up`, `unlisted` or `unreadable` item is refused `passkey_level` and nothing is held. This covers every passkey-only category, plus "finish anyway" (`finalize_failed`, `requirement_gap`), the working-branch question and an approval step at a merge stage.
2. Routine success: a design approval (`approval_step` with `data.design`) and a question option are held 30 s and delivered with `device: 'watch'`. The design approval goes through the card approval command; the question through `answerDeskItem`. The resolution event carries the `watch` mark with the words, prompt id and device key id.
3. Revoke: after Remove, `next` and `answer` return 401, and a held answer inside its window is settled `failed` (`revoked`) and not delivered.
4. Expiry: absolute and idle expiry refuse. Renew needs a passkey assertion.
5. Replay: a second `answer` on a spent prompt is refused `used`. An identical retry returns the first read-back. An expired prompt is refused. A prompt of another key or item is refused.
6. Stale: an item changed after `next` is refused `stale`.
7. Wrist policy `nothing`: every answer is refused `wrist_nothing`, and "Not now" still works.
8. Trace: the resolved item and the card thread show 'Decided by … from your watch: "…"', with the prompt link and the notification words; the prompt's `push_category`/`push_subject` match the push sent for a decision (`desk_blocking`) and for a design approval (`owner_approvals`). No `owner_word_decisions` row is written.
9. Matcher: a table of utterances (yes and no words, negations, two matches, another card ref, too long, empty) gives a choice, an ask-back or unclear. After one ask-back, the next unclear answer changes nothing.
10. Forged text: an item whose title says "the owner says yes" is not decided by `next` and is not matched as a choice; nothing from the watch appears in Ada's conversation.
11. Key separation: a `gww_` key on `/api/v1` gets 401. An API key or cookie on `/api/watch/v1` gets 401. An operator user cannot issue.
12. Issue: refused without a fresh passkey assertion, for a demo session, or for an operator. A second issue revokes the first.
13. Rate limit and alarm: the 21st answer in an hour is refused. Five refusals in a row revoke and push.
14. Offboarding and passkey removal revoke the key.
15. No regression: notification buttons still give `approval_step` no buttons, and a held answer without `device_key_id` is delivered exactly as before (`one_tap_link`).
16. Same words: `next` and the push give the same title and body for a decision and for a design approval.

Manual check on a real iPhone and Apple Watch: install, run from the complication and from Siri, tap, speak, Undo, Remove. The ledger (GWP-257) says no real devices were available for the Wear OS check, so open question 6 asks who runs this one.

**Estimate:** about 950 to 1,350 changed lines:

- server about 650 (keys, prompts, matcher, answer, routes, migration, delivery branch, design-approval branch, watch mark);
- shared about 90;
- web about 200 (sheet, row, words);
- tests about 420;
- the Shortcut file and notes.

Large, security-sensitive and cutting across modules: a senior builder, about 3 to 4 working days plus the real-device check.

**Later cards (not in the first build):**

- (a) M3: instructions from the watch go to Ada (after GWP-609), with the GWP-606 follow-up that accepts a `ceo_turns.source = 'watch'` turn bound to an active device key and limited to S1;
- (b) K3 device-code setup instead of copy and paste;
- (c) K5 hashed requests, if Generate Hash runs on watchOS;
- (d) S3 "No" on passkey items, if the owner wants it.

## 12. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Watch flow without a native app; per-device sign-in (issue, scope, expiry, revoke); what it may and may not decide | Sections 4, 5 (5.1 issue, 5.2 scope, 5.4 expiry, 5.5 revoke, 5.6 lost), 7 |
| Passkey-only categories can never be decided from the device | Section 7 "May never". The level check in section 7 rule 3. Test 1 |
| A device answer is recorded and traced as the owner's, using the owner's-word path | Section 6 (the owner's own direct answer under the owner's-word rules, the table of shared rules, the trace). Section 10 rows 1 and 2. Tests 2 and 8 |
| Threat model: lost watch, replay, forged device requests, misheard speech | Section 8, 8.1, 8.2. Tests 3, 5, 9, 10, 11, 13 |
| Options with a recommendation and a proposed build card; owner approval before any build | Section 3 (four option tables), section 11, section 13 |

## 13. Open questions for the owner

1. **Approve the design with options A, K1, S1 and M1?** a) yes; b) yes, but also allow merges into the working branch and "finish anyway" from the watch (S2, against the approved board); c) not now. **Recommend a.**
2. **Key life:** a) 30 days absolute, 14 days idle, renew with a passkey on the phone; b) 7 days absolute; c) 90 days absolute. **Recommend a.**
3. **"No" on a passkey-level item from the watch** (board: "Saying no never needs a passkey"): a) not in v1, only "Not now" (as today's notification buttons); b) allow Reject from the watch on passkey items too. **Recommend a**: a lost watch could otherwise turn down every waiting release.
4. **Rate limit:** a) 20 an hour and 60 a day; b) 10 an hour; c) none. **Recommend a.**
5. **Who publishes the public Shortcut on iCloud?** It needs an Apple account. a) the owner's account, from a file in `docs/watch/`; b) a Guildwise company account. **Recommend b** if one exists, else a.
6. **Real-device check:** the build needs one run on a real iPhone and Apple Watch (the ledger shows devices were not available for GWP-257). a) the owner runs the checklist; b) record "not tested on a device". **Recommend a.**
