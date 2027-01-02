# GWP-258 (2.0 C4): Devices and wrist policy

Design report. First read on `main` at 7c9c97050 (A2 merged). **Revised on `development` at 287c34bd1**, where C1
(GWP-261), C2 (GWP-260) and C3 (GWP-259) have landed. Section 0 lists the changes. Sections 5 and 6 are the build.

## 0. Review against the landed C1, C2 and C3 (revision 2)

| # | Assumption | Landed code | Result |
| --- | --- | --- | --- |
| 1 | C1 exports `deskItemLevel(item)` | The function is `levelOf(row)` in `apps/server/src/queries/desk.ts`. It returns `{level, levelReason, levelText}` and is fail-safe to `passkey`. Push code imports it `as deskItemLevel`. C2 wraps it in `push/desk-actions.ts`: `isRoutine(item)` and `directRefusal(item, action)`, which also refuses `STEP_UP_APPROVALS` approvals. The row must come from `DESK_ITEM_SQL` / `loadDeskItemForPush` (kind, subkind, data). | **Revised:** use `isRoutine` / `directRefusal`. No new classifier. |
| 2 | C2 builds buttons in `pushActionsFor` via `actionsFor` in `onDeskItem`; passkey items get Review + Not now; there is a direct-apply path | Holds. `pushActionsFor(ctx, userId, itemId)` does it. Buttons carry `mode` (`confirm` \| `direct` \| `review` \| `not_now`). The direct path is `push/direct-answers.ts applyDirectAnswer`, plus a re-check at delivery in `deliverDuePendingAnswers`. Two details matter: the service worker (`public/sw.js allowed()`) lets `review`/`not_now` point only at `/desk…` and answers only at `/m/desk/…`, and `applyDeskAction` (the confirm page) has **no level check at all**. | Confirmed. The rows go into `pushActionsFor` (no rename). The test push needs a new mode (6.3, 6.4). |
| 3 | The wrist policy and C2's "Answer from notifications" are one setting | They are one setting, but C2 stores it as a **boolean in its own per-user table `push_answer_settings`** (`enabled`; no row = default). The C2 report says C4 can reuse it. API: `GET/PUT /api/push/answer-setting` (`AnswerSettingSchema {enabled, explicit, phoneAdded}`). Web: `AnswerFromNotifications.tsx` in NotificationSettings. E2E spec `desk-notification-answers.spec.ts` PUTs `{enabled}`. | **Revised:** the wrist policy lives in `push_answer_settings`. No `push_prefs.wrist` column and no data migration (6.1, 6.3). |
| 4 | C2 waits for a "phone added" fact from C4 (`hasPairedPhone`) | C2 defines `phoneAddedFor(ctx, userId)` in `push/answer-setting.ts`, using the label regex `^(Android\|iPhone\|iPad)`, with the comment "C4 replaces only this function". | **Revised:** no `hasPairedPhone`. Replace the body of `phoneAddedFor` (6.3). |
| 5 | C3 provides `checkAssertion` and a "my approval passkeys" query | `auth/webauthn-assertion.ts checkAssertion` exists, but its input is flat: `{spki, alg, rpId, origin, challenge, storedSignCount, authenticatorData, clientDataJSON, signature}`. It returns `{ok:true, signCount} \| {ok:false, reason}`. Approval passkeys are **workstation-only all the way through** `commands/desk-passkey.ts`: `myApprovalPasskeys` (shared schema has `workstationId: z.uuid()` required), `issueDeskPasskeyChallenge` (credential list), `verifyDeskPasskeyAssertion` (lookup, user handle `passkeyUserHandle(user, workstation)`), `PasskeyProof.workstationId: string`, and `passkeyApprovedEvents` (`WorkstationPasskeyUsed` on the workstation stream). The proof stays on the server; it is not sent to a runner. | **Revised:** call the flat signature. Adding phone passkeys to C3 touches the five places above (6.3 "C3 extension"). |

What these changes mean for the behaviour:

- **"Nothing" now means Review only.** Under C2 alone, a person whose switch is off (`explicit = false`) got the
  confirm-page buttons. Under C4, the same stored value (`enabled = false`) is the wrist policy `nothing`, which gives
  **Review only** (card AC). A person with **no row** and no phone keeps the confirm-page buttons, so the old way is
  unchanged for people who never touch the setting.
- C2's switch in NotificationSettings stays. It is a second view of the same value, so the C2 E2E spec is unchanged
  and no `aom e2e-change` is needed. The Devices page shows the drawn d-03 card (two choices) over the same API.

## 1. The question

Build Settings > Phones and watches (s-08) and the phone/watch setup (d-01 to d-03). That means:

- a device list showing what each device may decide;
- the wrist policy (`routine` | `nothing`);
- quiet hours that hold routine items;
- "Send a test";
- adding a phone by QR code, which signs in with a passkey and offers install.

The card leaves three decisions to the architect: which device records feed the list, the pairing-code format and
lifetime, and where "routine" is classified.

## 2. Findings (current code)

| Area | What exists |
| --- | --- |
| Push devices | `push_subscriptions` (migration 2210): one row per browser endpoint, `label` from the user agent, created/last success/last failure/failure count. Routes in `apps/server/src/routes/push.ts`: `GET/POST /api/push/subscriptions` and `DELETE /api/push/subscriptions/:id` (own rows only). Web: `usePushDevices`, `useRemovePushDevice`, `lib/push.ts removeDevice`, and "Your devices" in `NotificationSettings.tsx`. |
| Runner paired devices | `apps/runner/src/window/pairing.ts` DeviceStore holds browsers paired to the runner's **local** approvals page (`window/devices.json` on that computer, paired with `guildwise-runner approvals pair <code>`). The server never sees these. |
| Preferences | `push_prefs (user_id, org_id, categories jsonb, quiet jsonb)`; `org_id = 0000…` is the person's default row. `loadPreferences` reads the org row, else the default row, else defaults. `savePreferences` with `allOrgs` deletes the per-org rows. |
| Answer setting (C2) | `push_answer_settings (user_id PK, enabled, updated_at)` (migration 3049). `answerSettingFor` returns `enabled` = the row, else `phoneAddedFor`. `saveAnswerSetting` stores it. |
| Quiet hours | `prefs.ts inQuietHours(q, at, tz)` with `localMinutes`; it wraps midnight and uses the user's zone from `users.timezone`. In `notifier.ts notifyUsers`, a `normal` notice inside quiet hours is **dropped** (`continue`) and a `blocking` one goes through. Every Desk decision push (`onDeskItem`, category `desk_blocking`) is `blocking`, so today quiet hours never hold a decision. A second `inQuietHours` exists in `ceo/notify.ts:16` (owner e-mail); it is not touched here. |
| Buttons (C2) | `pushActionsFor` handles three cases. A passkey item gets Review + Not now. A routine item gets a token per answer (`/m/desk/<token>`, `mode:'direct'` when the setting is on, else a confirm link) and then Not now. An item with no quick actions gets none. `applyDeskAction` (confirm page) spends the token and calls `resolveDeskItem`/`answerDeskItem` with no level or policy check. `applyDirectAnswer` checks `setting_off` (token left unspent so the worker opens the confirm page) and then `directRefusal`. |
| Service worker | `apps/web/public/sw.js` `cleanActions`: at most 3 actions. `allowed(url, mode)`: `review`/`not_now` only to `/desk…`, answers only to `/m/desk/…`. On click, the action follows its mode. |
| Test | `POST /api/push/test` sends "Test notification / Push notifications work on this device." to every device and returns `{sent, failed}`. No buttons, no device choice. |
| Passkeys | **Workstation approval passkeys** (`workstation_passkeys`, projection, `workstation_id NOT NULL`). Registration is in `commands/passkeys.ts` (`@simplewebauthn/server`, UV required, RP = `passkeyRp(ctx)`). C3 verifies Desk approvals on the server with `checkAssertion`. **There is no passkey sign-in to the web app.** `SESSION_METHODS` = password, password_totp, password_recovery, invitation, email_verification, demo. |
| PWA | `lib/pwa.ts isStandalone()` and `isIos()`. `PushPrompt.tsx` shows the iOS "Add Guildwise to your Home Screen" hint. **No `beforeinstallprompt` handling.** |
| QR | `apps/web/src/lib/qr.ts` (`qrcode-generator`) and `components/security/QrCode.tsx`: reuse them. |
| Public routes | `/recover-2fa` keeps its token in the URL fragment, a precedent for `/pair#<token>`. |
| Scheduler | `scheduler/scheduler.ts run()` runs every 15 s and already runs `followUpSweep` and `ownerPendingSweep`. Held pushes are released here; there is no second scheduler. |

## 3. Design inputs (boards and spec)

- W1: a phone is added by scanning a code. It signs in with a passkey, offers install and asks for notifications (d-01).
- W2: the wrist may decide routine decisions (**on unless changed**) or nothing (d-03).
- W7: quiet hours hold routine items; anything blocking a release still comes through (s-08).
- D3: one-tap answers are on once a phone is added and can be turned off (C2). D4: passkey items get Review and Not now only.
- G5: the server decides what an item is and what may approve it. Nothing a phone or watch sends is trusted for that.

Drawn words (GW2-02-SCREENS, use exactly):

- s-08: "Phones and watches", "Where decisions reach you, and what each device may decide.", "Add a device",
  "Passkey · may decide everything", "Passkey with fingerprint · may decide everything",
  "No passkey · routine decisions only", "Active", and from the prototype's empty rows "Not added" and "Add".
  Also "Quiet hours", "Hold routine decisions between 22:00 and 07:00. Anything blocking a release still comes
  through." (the times are the user's values), and "Send a test".
- d-01..d-03: "Decide from your phone and your wrist", "The team stops only when a decision is yours. Answer it wherever
  you are and they carry on.", "1. Scan with your phone", "Opens Guildwise, signs you in with your passkey and offers
  “Add to Home Screen”. Then allow notifications.", "{name} is connected.", "2. Approve from your watch", "Routine
  decisions get Approve and Not now buttons on your wrist. Anything that changes your main code, your live site or what
  the team can reach shows “Open on phone” and asks for your passkey.", "Wear OS and Galaxy Watch", "Buttons on your
  wrist, straight from your Android phone. Nothing to install.", "Turn on" / "On", "Apple Watch", "Shows each decision. A
  tap opens it on your iPhone. Buttons on the watch itself come later.", "Shows, tap to open", "Skip for now",
  "Send a test to my wrist", "Done".
- Policy card: "What your wrist may decide", "Routine decisions", chip "On unless you change it", "Answer questions,
  approve plans, tool installs from the trusted list, retries. All can be undone for 30 seconds.", "Nothing: just tell
  me", "The watch shows what is waiting. You decide on the phone.", "Never from the wrist: code merges, releases to your
  live site, new access for an agent, secrets, spending, deleting. Saying no never needs a passkey."
- Vocabulary (s4): Computer (not workstation), Routine, Needs your passkey.

Not drawn: the phone side of pairing, the expired/used code state, the failed state of the device list, and the
results of "Send a test". These states use words built from the drawn vocabulary, as in C3, kept in one constants file
so the owner can change them in one edit. The proposed words are in 6.6.

## 4. Options compared

| Question | Options | Choice |
| --- | --- | --- |
| Device list source | (a) server `push_subscriptions`; (b) runner DeviceStore; (c) both | **(a)**. s-08 is "where decisions reach you", which is where a push lands. The runner store is local to one computer, the server cannot read it, and it must stay unchanged. Extend `push_subscriptions` (kind, passkey, paired, watch); no second device store. |
| How the phone "signs in with a passkey" | (a) the phone signs in with an existing account passkey; (b) the QR token signs the phone in and the phone **creates** its passkey in the same step; (c) password sign-in, then link | **(b)**. No account passkeys exist today, so (a) has nothing to sign in with. The token is single-use and short-lived, and it only lets the phone create a passkey (user verification required) bound to the user. The session comes from that passkey. Later sign-ins on the phone use the passkey; this matters on iPhone, where the installed app does not share Safari's cookies. |
| Where the phone passkey lives | (a) `workstation_passkeys`; (b) a new `user_passkeys` table | **(b)**. Workstation passkeys are bound to a computer (`workstation_id NOT NULL`, projection). A sign-in passkey is not. Same key shape (SPKI, alg, sign count), so `checkAssertion` works unchanged. |
| Pairing code | (a) short typed code; (b) random 256-bit token in the URL fragment | **(b)**. `https://<origin>/pair#<token>`, where the token is 32 random bytes, base64url, and only `sha256(token)` is stored. The fragment never reaches server logs or Referer. **Lifetime 5 minutes, single use, one open code per user** (a new code ends the old one). |
| How the computer learns "connected" | (a) websocket event; (b) poll the pairing status while the code is shown | **(b)**. A 2 s `refetchInterval` runs only while a code is waiting (at most 5 min). On `connected`, invalidate the device list. Simple, and no new channel. |
| Where "routine" is decided | (a) client flag; (b) C1's server function, both when the payload is built **and** when the answer arrives | **(b)**. C2's `isRoutine` / `directRefusal` (over C1's `levelOf`) are used in `pushActionsFor` and `onDeskItem` (hold) and again in `applyDeskAction` and `applyDirectAnswer`. |
| Wrist policy vs C2's "Answer from notifications" | (a) two settings; (b) one setting | **(b)**. The boards draw one control, and C2 built the same words. `routine` = enabled, `nothing` = disabled. |
| Policy storage (revised) | (a) new `push_prefs.wrist` column; (b) C2's `push_answer_settings` | **(b)**. It is already per user and is the push setting C2 made for this purpose. (a) would leave two stores of one value. No data migration. |
| Quiet-hours hold | (a) drop (today's `normal` behaviour); (b) hold in a table and release from the 15 s scheduler tick | **(b)**, for routine Desk decisions only. Everything else keeps today's quiet-hours behaviour. |

## 5. Decision table: buttons on a Desk decision push

All decided in C2's `pushActionsFor(ctx, userId, itemId)` (`push/desk-actions.ts`), still called by `onDeskItem`
through `actionsFor`. The setting `s = await answerSettingFor(ctx, userId)`.

| # | Condition (first match wins) | Buttons | Today |
| --- | --- | --- | --- |
| 1 | item not open, or the person may not act (`mayAct`) | none | C2 |
| 2 | `!isRoutine(item)` (passkey level, unreadable) | **Review** + **Not now** (`mode: review` / `not_now`) | C2 |
| 3 | `quickActionsOf(item)` empty | none | C2 |
| 4 | `s.explicit === false` (wrist policy **nothing**) | **Review** only: `{action:'review', title:'Review', url:'/desk#desk-item-<id>', mode:'review'}` | **new (C4)**. Under C2 this was confirm links |
| 5 | `s.enabled` (own choice on, or default with a phone added) | one-tap answers (`mode: direct` unless `directRefusal`) + Not now | C2 |
| 6 | otherwise (no choice and no phone: the old way) | confirm-page links (`/m/desk/<token>`) | C2 |

In code, insert one line after the `quick.length === 0` check:

```ts
const setting = await answerSettingFor(ctx, userId);
if (setting.explicit === false)
  return [{ action: 'review', title: 'Review', url: deskUrl, mode: 'review' }];
const direct = setting.enabled;
```

The server re-checks when an answer arrives (AC 7), never trusting the client:

- **`applyDeskAction` (confirm page).** After the token is spent and the item is loaded, and before
  `resolveDeskItem`/`answerDeskItem`, load the item with `loadDeskItemForPush` (the level needs `card_policy` etc.)
  and use the existing `refuse(code, err)` (audited `DeskNotificationActionTaken refused`):

  ```ts
  if (directRefusal(item, t.action) === 'passkey_level')
    return refuse('passkey_level', new HttpError(403, 'passkey_level', 'this decision needs your passkey: open it on your phone or computer'));
  if ((await answerSettingFor(ctx, user.id)).explicit === false)
    return refuse('wrist_nothing', new HttpError(403, 'wrist_nothing', 'answers from notifications are off: open it on the Desk'));
  ```

  Only `passkey_level` is enforced here, not `not_quick`: the confirm page may still take any quick answer of a
  routine item, as today. The token is spent first, as today, so a refused tap cannot be replayed after the policy
  changes back.
- **`applyDirectAnswer`.** It already refuses `setting_off` when `!enabled` (which covers `nothing`), and the token is
  left unspent. The worker then opens the confirm page, which refuses `wrist_nothing` for `explicit === false`.
  `directRefusal` already refuses `passkey_level`. No change.
- Add `'wrist_nothing'` to the refusal list the confirm page / worker map to words (`DIRECT_ANSWER_REFUSALS` if the
  confirm page reads it; otherwise only the HTTP code).

## 6. Design

### 6.1 Data model (one migration, next free number when built (≥ 3050); additive only)

```sql
-- Devices: what kind, which sign-in passkey made it, when it was paired, the watch that mirrors it.
ALTER TABLE push_subscriptions
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'computer' CHECK (kind IN ('phone','tablet','computer')),
  ADD COLUMN IF NOT EXISTS passkey_id uuid,
  ADD COLUMN IF NOT EXISTS paired_at timestamptz,
  ADD COLUMN IF NOT EXISTS watch text CHECK (watch IN ('wear_os'));
-- backfill with the same rule as C2's phoneAddedFor, so "phone added" gives the same answer for everyone:
UPDATE push_subscriptions SET kind = CASE WHEN label ~ '^iPad\M' THEN 'tablet'
  WHEN label ~ '^(Android|iPhone)\M' THEN 'phone' ELSE 'computer' END;

-- Sign-in passkeys (not workstation approval passkeys). Same key shape as workstation_passkeys.
CREATE TABLE IF NOT EXISTS user_passkeys (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, credential_id text NOT NULL UNIQUE,
  public_key text NOT NULL,            -- SPKI DER base64 (coseToSpki), as workstation_passkeys
  alg integer NOT NULL, sign_count bigint NOT NULL DEFAULT 0, transports jsonb NOT NULL DEFAULT '[]',
  name text NOT NULL, created_at timestamptz NOT NULL, last_used_at timestamptz, removed_at timestamptz);
CREATE INDEX IF NOT EXISTS user_passkeys_user ON user_passkeys (user_id) WHERE removed_at IS NULL;

-- QR pairing codes: hash only, 5 minutes, single use.
CREATE TABLE IF NOT EXISTS device_pairings (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, token_hash text NOT NULL UNIQUE,
  created_session_id text NOT NULL, created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  used_at timestamptz, ended_at timestamptz, passkey_id uuid);

-- Routine decisions held during quiet hours.
CREATE TABLE IF NOT EXISTS push_held (
  user_id uuid NOT NULL, org_id uuid NOT NULL, desk_item_id uuid NOT NULL, held_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, desk_item_id));

ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS passkey_id uuid;  -- the sign-in passkey of a passkey session
```

**Revised:** there is no `push_prefs.wrist` column. The wrist policy is `push_answer_settings.enabled` (C2), with no
schema change.

All new tables are operational, like `push_subscriptions`, `desk_action_tokens` and `push_answer_settings`. They have no
FK to projection tables, so the replay's TRUNCATE leaves them alone. When adding the session method, check
`projections/rebuild.ts` and any CHECK on `auth_sessions.method` / `sign_ins.method`.

### 6.2 Shared (packages/shared)

`api/push.ts`. All new fields are optional with defaults, so old payloads parse.

- `WRIST_POLICIES = ['routine','nothing']`, `WristPolicySchema`.
- **Revised:** `AnswerSettingSchema` + `wristPolicy: WristPolicySchema.default('routine')`. The server derives it:
  `explicit === false ? 'nothing' : 'routine'`. `AnswerSettingUpdateSchema` stays `{enabled}`: the d-03 card sends
  `routine → true`, `nothing → false`. `PushPreferences*` are **not** changed.
- `PushDeviceSchema` gains:
  - `kind: z.enum(['phone','tablet','computer']).default('computer')`;
  - `passkey: z.boolean().default(false)`;
  - `pairedAt: iso.nullable().default(null)`;
  - `watch: z.enum(['wear_os']).nullable().default(null)`;
  - `mayDecide: z.enum(['everything','routine','nothing']).default('routine')` (computed on the server, display only).
- `PushTestRequestSchema = z.object({ deviceId: z.uuid().optional() })`. An empty body means all devices, as today.
- `PushDeviceUpdateSchema = z.object({ watch: z.enum(['wear_os']).nullable() })`.
- **Revised:** `PushActionSchema.mode` gains `'test'` (a button that changes nothing; see 6.4 for the worker).

Other shared changes:

- `api/devices.ts` (new):
  - `DEVICE_PAIRING_TTL_MS = 300_000`;
  - `DevicePairingSchema {id, url, expiresAt}`;
  - `DevicePairingStateSchema {state: 'waiting'|'signed_in'|'connected'|'expired'|'used', device?: PushDevice}`;
  - `PairOptionsRequest {token}`, `PairOptionsResponse {options (PublicKeyCredentialCreationOptionsJSON), state}`;
  - `PairCompleteRequest {token, state, credential}`;
  - `PasskeySignInOptionsResponse`, `PasskeySignInRequest`.
- `security/index.ts`: add `'passkey'` to `SESSION_METHODS`. `sessionMethodProvesFactor` stays
  `startsWith('password')`, so a passkey session is **not** fresh for step-up, and password/TOTP step-up keeps working.
- Events (`defineEvent`, user stream, user scope):
  - `DevicePaired {pairingId, passkeyId, subscriptionId?, label}`;
  - `DevicePairingRefused {pairingId?, reason: 'expired'|'used'|'bad_passkey'|'unknown'}`;
  - `DeviceRemoved {subscriptionId, passkeyId?}`;
  - `WristPolicyChanged {policy}`.

  The session itself is audited by `SessionStarted`, as today.
- **Revised, C3 extension:** `MyApprovalPasskeysResponseSchema` items get `workstationId: z.uuid().nullable()` and
  `kind: z.enum(['computer','phone']).default('computer')`. Making a field nullable only widens what is accepted; check
  the web readers of `workstationId`.

### 6.3 Server (apps/server)

**`push/answer-setting.ts`** (revised; this is C2's module and the only store of the wrist policy):

- `phoneAddedFor`: replace only its body with
  `SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND kind IN ('phone','tablet') LIMIT 1`. This gives the same
  answer as today, because of the backfill and `kindOf` for new rows, and it also covers paired phones. Do not add a
  `hasPairedPhone`.
- `answerSettingFor` adds `wristPolicy`.
- `saveAnswerSetting` appends `WristPolicyChanged` when the value changes.

**`push/prefs.ts`**: `inQuietHours` is unchanged. Add `quietNow(ctx, userId, orgId)`, which loads prefs and
`users.timezone` once. No wrist code here.

**`push/notifier.ts`**:

- `PushNotice` + `holdItemId?: string`: a routine Desk decision that is held, not dropped, in quiet hours.
- `notifyUsers`:
  - compute `quiet` once (move the tz lookup up);
  - `priority === 'normal' && quiet` → skip (as today);
  - `notice.holdItemId && quiet` → `INSERT INTO push_held … ON CONFLICT DO NOTHING`, then skip. No `push_deliveries`
    claim, so the release can claim;
  - `blocking` without `holdItemId` → goes through, as today.
- `onDeskItem` (the "decision for me" branch): set `holdItemId: d.id` when `isRoutine(d)` (the row there already has
  the columns `levelOf` needs; it already computes `desk.level`). Passkey items come through quiet hours (W7: "anything
  blocking a release still comes through"). Extract the recipients + notice part into
  `deskDecisionNotice(ctx, itemId)` so the release reuses it.
- `releaseHeldPushes(ctx)` (exported; called from `Scheduler.run()` next to `followUpSweep`, with the same
  `.catch(log)`). For each user with held rows, oldest first:
  - drop rows older than 24 h;
  - if that row's org is no longer in quiet hours, delete the row. If the item is still open and Waiting on you, send
    it through `notifyUsers` to that one user without `holdItemId` (fresh buttons, fresh tokens);
  - at most 5 pushes per user per release. The rest are only deleted; they are "shown as waiting" by the badge count
    and the Desk;
  - use `state: 'held:<held_at>'` so the 24 h dedupe does not swallow it.

**`push/desk-actions.ts`**: row 4 in `pushActionsFor` and the two re-checks in `applyDeskAction` (section 5).
`direct-answers.ts` is unchanged.

**`push/sender.ts`**:

- `kindOf(userAgent)`: `iPhone|Android.*Mobile` → phone, `iPad|Android` → tablet, else computer.
- `addSubscription` takes `kind`, `passkeyId` and `pairedAt`.
- `sendToUser` takes `opts.subscriptionId` (one device).

**`routes/push.ts`**:

- `GET /api/push/subscriptions` adds `kind`, `passkey` (the `passkey_id` of a non-removed user passkey), `pairedAt`,
  `watch` and `mayDecide`:
  - `everything` when the device has a sign-in passkey, or when it is a `computer` and the person has a non-removed
    workstation passkey on an active workstation (`myApprovalPasskeys` non-empty);
  - else `nothing` when the wrist policy is `nothing`;
  - else `routine`.
- `POST /api/push/subscriptions`: `passkeyId = session.passkeyId`, `pairedAt = now` when the session is a passkey
  session, and `kind = kindOf(ua)`. Unchanged for password sessions.
- `PATCH /api/push/subscriptions/:id` (`PushDeviceUpdateSchema`, own rows): the watch flag (d-02 "Turn on").
- `DELETE /api/push/subscriptions/:id`: when the row has a `passkey_id` and no other subscription uses it, also set
  `user_passkeys.removed_at` and delete the `auth_sessions` with that `passkey_id`. A removed phone is signed out and
  cannot sign in with that passkey again. Append `DeviceRemoved`.
- `POST /api/push/test` takes an optional `{deviceId}` and returns 404 when the device is not the person's. The payload
  is as today plus buttons by policy. **Revised:** these buttons use `mode:'test'`:
  - `routine` → `[{action:'test-approve', title:'Approve', url:'/settings/devices', mode:'test'},
    {action:'test-notnow', title:'Not now', url:'/settings/devices', mode:'test'}]`;
  - `nothing` → `[{action:'test-review', title:'Review', url:'/settings/devices', mode:'test'}]`.

  These buttons change nothing anywhere.
- `GET/PUT /api/push/answer-setting` is unchanged apart from the added `wristPolicy` in the response.

**`routes/devices.ts`** (new) + **`commands/device-pairing.ts`** (new):

- `POST /api/devices/pairings` (full session, not `demo`; 10 per hour per user): ends the person's open codes, creates a
  row, and returns `{id, url: '<publicOrigin>/pair#<token>', expiresAt}`.
- `GET /api/devices/pairings/:id` (own) returns one of:
  - `waiting`;
  - `signed_in` (passkey made, no subscription yet);
  - `connected` (a subscription with that `passkey_id` exists; returns the device);
  - `expired`;
  - `used` (ended or replaced).
- `POST /api/pair/options` (public, rate-limited per IP like login). With a valid token it returns registration options
  for that user (`passkeyRp`, `residentKey: 'required'`, `userVerification: 'required'`, `attestationType: 'none'`,
  `excludeCredentials` = the user's sign-in passkeys, user handle = the user id bytes). It also returns a `signValue`
  state binding `{pairingId, challenge, exp: 5 min}` (the `TOKEN_PURPOSE` pattern in `commands/passkeys.ts`). It does
  not spend the token. With an invalid token it returns 410 `pairing_expired` / 409 `pairing_used` and appends
  `DevicePairingRefused`.
- `POST /api/pair/complete` (public), in this order:
  1. Verify the registration with `verifyRegistrationResponse`: expected challenge from the state, origin/rpId from
     `passkeyRp`, UV required.
  2. Spend the token atomically: `UPDATE device_pairings SET used_at=$now, passkey_id=$p WHERE id=$1 AND used_at IS NULL
     AND ended_at IS NULL AND expires_at > $now`. If 0 rows change, return 409 `pairing_used` and do not store the
     new passkey.
  3. Insert `user_passkeys`, named "{first name}’s phone" for phone/tablet, else the UA label.
  4. Call `createSession(ctx, userId, meta, 'passkey')` with `passkey_id`, set the cookie, and append `DevicePaired`.

  The new-device sign-in mail (`createSession`) is the owner's alarm if someone else used a photographed code.
- `POST /api/auth/passkey/options` + `POST /api/auth/passkey/login` (public, login rate limits, `login_failures` reason
  `passkey`): discoverable-credential sign-in (no `allowCredentials`). The assertion is checked against non-removed
  `user_passkeys` with **`checkAssertion({spki, alg, rpId, origin, challenge, storedSignCount, authenticatorData,
  clientDataJSON, signature})`** (C3's flat signature, revised). Then update `sign_count` and `last_used_at`, and call
  `createSession(…, 'passkey')`. The challenge is single use and lives 3 minutes, in a signed state value or a small
  table, like C3's challenges.

**C3 extension** (revised: the touch points are now known, all in `commands/desk-passkey.ts`). With it, a phone added
here can approve passkey items, matching s-08 "Passkey with fingerprint · may decide everything".

1. `myApprovalPasskeys`: `UNION ALL` the person's non-removed `user_passkeys` (`workstationId: null`,
   `workstationName: null`, `kind: 'phone'`).
2. `issueDeskPasskeyChallenge`: the credential list also includes those `user_passkeys.credential_id`.
3. `verifyDeskPasskeyAssertion`: if the credential is not a workstation passkey, look it up in `user_passkeys`
   (`user_id = user.id`, not removed). Check `userHandle`, when sent, against the user-id bytes (the handle set at
   pairing), not `passkeyUserHandle(user, workstation)`. Then run the same `checkAssertion`.
4. `PasskeyProof.workstationId: string | null` and a `source: 'workstation' | 'user'` field.
5. `passkeyApprovedEvents`: emit `WorkstationPasskeyUsed` only for `source === 'workstation'`. For `user`, update
   `user_passkeys.sign_count/last_used_at` in the approving transaction (an operational table, no event). The audit
   event `DeskPasskeyApprovalChecked` already has `workstationId` optional.

The proof never goes to a runner, and the runner's local approvals (GWP-31) are not touched. This extension is the
part the **security review** must look at: a passkey made by scanning a code from a signed-in computer gets the same
approval power as a workstation passkey. If the review refuses it, drop the five steps; a phone then shows
"No passkey · routine decisions only" and nothing else changes.

### 6.4 Web (apps/web)

**`pages/settings/Devices.tsx`** at `/settings/devices` (s-08). Link it from `Settings.tsx` with a "Phones and
watches" link next to `NotificationSettings`, until D4's settings shell exists. Content:

- The header: "Phones and watches" / "Where decisions reach you, and what each device may decide." / "Add a device"
  (→ `/start/devices`).
- One row per device:
  - an icon by kind and the name (label);
  - the decide line from `mayDecide`: "Passkey · may decide everything" (computer), "Passkey with fingerprint · may
    decide everything" (phone), or "No passkey · routine decisions only";
  - a muted line with the added and last-used dates;
  - the chip "Active" when the failure count is 0, otherwise today's NotificationSettings wording for an unreachable
    device;
  - Remove.

  A phone with `watch='wear_os'` adds a row labelled "Wear OS watch" (6.6) with "No passkey · routine decisions only"
  (or the `nothing` line). Its Remove clears the flag.
- Empty state (as in the prototype): the three rows computer/phone/watch with "Not added" and "Add".
- Waiting state: `PageSkeleton` while loading. Failed state: `ErrorBox` with Try again.
- The "What your wrist may decide" card (shared component `WristPolicyCard`, also used on d-03), shown when the person
  has a phone. **Revised:** it reads `useAnswerSetting()` (`wristPolicy`) and saves with `useSaveAnswerSetting()`
  (`routine → true`, `nothing → false`). It shows the chip "On unless you change it" while `explicit === null`, and the
  saved value after a reload.
- The "Quiet hours" card: a switch + start/end time inputs (the same `quietHours` field and inputs as
  NotificationSettings) and the drawn sentence with the user's times.
- "Send a test": a select of "All devices" + each device, then `useSendPushTest({deviceId})`. Waiting = the button
  loading; sent / failed = toasts (6.6).

**Revised:** `AnswerFromNotifications.tsx` (C2's switch in NotificationSettings) stays as it is. It is the same setting
and query, so both views agree.

**`pages/StartDevices.tsx`** at `/start/devices` (d-01..d-03, inside `RequireAuth`):

- Call `useCreatePairing` on mount and on "Show a new code", and show the URL with `QrCode`.
- `useDevicePairing(id)` polls every 2 s while the state is `waiting` or `signed_in`.
  - On `connected`: show "{label} is connected." and invalidate `['push','devices']` and the answer-setting query.
  - On `expired` / `used`: show the failed state with a new-code button.
- Step 2 (watch), the policy card, "Send a test to my wrist" and "Done", as drawn. "Skip for now" goes back. "Turn on"
  sends the `PATCH` for the watch flag.

**`pages/Pair.tsx`** at `/pair`: public. The token comes from `location.hash`; drop it at once with
`history.replaceState`. The steps:

1. Waiting: the title, the drawn d-01 sentence, and a button that starts the passkey (WebAuthn needs a tap on iOS).
   Call `@simplewebauthn/browser startRegistration` with the options, then `POST /api/pair/complete`.
2. Signed in: "Allow notifications" via `usePushSubscription().enable()`. It sends the passkey session, so the
   subscription is linked. On iPhone in a Safari tab, show the existing iOS Home Screen hint instead.
3. Install offer: on Android/Chromium, an "Add to Home Screen" button from the deferred `beforeinstallprompt`; on
   iPhone, the iOS hint. **Not shown when `isStandalone()`** (AC 3).
4. Failed (expired, used, or passkey refused): the 6.6 words. Nothing is added.

**Other web changes:**

- `lib/pwa.ts`: `captureInstallPrompt()` is called from `main.tsx` at start, because the event fires once, early.
  Add `useInstallPrompt() → {canInstall, install()}`.
- `pages/Login.tsx`: "Sign in with a passkey" when `window.PublicKeyCredential` exists (`startAuthentication`). This is
  needed on iPhone, where the installed app has its own cookies.
- `api/queries/push.ts`: `useSendPushTest` takes `{deviceId?}`; add `useUpdatePushDevice`. New
  `api/queries/devices.ts`: `useCreatePairing`, `useDevicePairing`, and the pair and passkey sign-in calls.
- **`public/sw.js` (revised)**: add `'test'` to `MODES`. In `allowed()`, `test` may point only at the same-origin
  `/settings/devices`. A `test` click closes the notification and focuses or opens that URL; it posts nothing. Do not
  change the other modes or their allowlists. Row 4 uses the existing `review` mode to `/desk…`.

### 6.5 Docs

- New help article `apps/web/src/help/articles/phones-and-watches.md`, registered where the other articles are listed.
  It covers: adding a phone by scanning, the passkey and install, the watch step, what each device may decide, the
  wrist policy, quiet hours (routine items held, passkey items come through, delivered when quiet hours end, the rest
  shown as waiting), Send a test, and removing a device (which signs it out). Use the screen words as drawn.
- `desk.md`, "Approve from a notification": say that "Nothing: just tell me" leaves only Review on a notification, and
  that quiet hours hold routine decisions.
- `docs/USER-GUIDE.md`: a "Phones and watches" section with the same content.
- Rebuild the assistant pack from the help, as C2 did.

### 6.6 Undrawn words (one constants file `apps/web/src/lib/device-words.ts`)

| Where | Words |
| --- | --- |
| Phone pairing, start button | "Use passkey" (the label on C3's sheet) |
| Phone pairing, after sign-in | "Then allow notifications." button "Allow notifications" |
| Install offer (Android) | "Add to Home Screen" |
| Code expired or used (phone and computer) | "This code has expired or was already used. Show a new code on your computer." / computer button "Show a new code" |
| Passkey refused or cancelled | "The passkey prompt was cancelled or timed out." + "Try again" (C3's text) |
| Device list failed | "Your devices could not be loaded." + "Try again" |
| Policy `nothing` line | "No passkey · Nothing: just tell me" |
| Wear OS row label | "Wear OS watch" |
| Test sent / failed | "Test sent to {n} device(s)" / "The test could not be delivered. Remove the device and add it again." (today's words) |
| Login | "Sign in with a passkey" |
| Confirm page, `wrist_nothing` | "Answers from notifications are off. Open it on the Desk." |

## 7. Acceptance criteria → design

| AC | Where |
| --- | --- |
| s-08 lists devices with what each may decide; remove; empty/waiting/failed | 6.3 `GET/DELETE /api/push/subscriptions` (+kind, passkey, mayDecide); 6.4 `Devices.tsx` |
| "Add a phone" QR → the phone opens the app, signs in with a passkey, registers for push, and appears without a reload | 6.3 pairings + `/api/pair/*`; 6.4 `StartDevices.tsx` polling and `Pair.tsx`; the subscription is linked by `passkey_id` |
| Install offered only when not installed | 6.4 `useInstallPrompt`, `isStandalone()` |
| Code single-use and short-lived; a second scan or an expired code fails and adds no device | 6.1 `device_pairings`; the atomic spend in `/api/pair/complete`; 5 min TTL; the failed state |
| Policy routine/nothing saved per user, survives reload | `push_answer_settings` (C2) + `wristPolicy`; 6.4 `WristPolicyCard` |
| routine → decide buttons; nothing → open only; non-routine/passkey items never | section 5 table, rows 2 and 4, in `pushActionsFor` |
| Button answer goes through the Desk path; server rejects a disallowed one | `applyDeskAction` → `resolveDeskItem`/`answerDeskItem` + `passkey_level`/`wrist_nothing` re-check; `applyDirectAnswer` `setting_off`/`directRefusal` (section 5) |
| Quiet hours hold routine items and deliver them at the end; others are pushed at once | 6.3 `holdItemId`, `push_held`, `releaseHeldPushes` in `Scheduler.run()` |
| Send a test to chosen device(s) with the policy's buttons; results | 6.3 `POST /api/push/test {deviceId}` with `mode:'test'` buttons; 6.4 |
| Screen words | section 3 + 6.6 constants |
| Old way works | runner DeviceStore untouched; NotificationSettings and C2's switch unchanged; password login unchanged; no row + no phone = today's confirm links; categories/quiet storage unchanged |
| Help / user guide | 6.5 |

## 8. Tests

- **shared:**
  - push schemas accept the device fields, the test body, `mode:'test'` and `AnswerSetting.wristPolicy`;
  - old payloads parse with defaults;
  - `SESSION_METHODS` has `passkey`, and `sessionMethodProvesFactor('passkey') === false`;
  - `MyApprovalPasskeys` accepts `workstationId: null`.
- **server `push.test.ts`:**
  - `pushActionsFor` covers all six rows; row 4 for `explicit=false` even with a phone; row 6 for no row and no phone;
  - `phoneAddedFor` gives the same answer for the backfilled labels;
  - quiet hours: a routine item is held (no push, a row in `push_held`) and a passkey item is sent;
    `releaseHeldPushes` releases after the end (wrapping midnight, in the user's zone), does not release a closed item,
    and sends at most 5 per user;
  - a test send to one device and to all carries the policy's `test` buttons;
  - a subscription from a passkey session gets `passkey_id`, `paired_at` and `kind`;
  - delete revokes the passkey and its sessions.
- **server `desk-notification-actions.test.ts`:** the confirm-page apply is refused with `passkey_level` and
  `wrist_nothing`, audited, and the token is spent. With no row and no phone it still applies (the old way).
- **server `device-pairing.test.ts` (new):**
  - options with a valid, an expired and a used token;
  - complete spends once (the second call → 409 and no passkey row); expired → 410;
  - one open code per user; the `GET` states;
  - passkey sign-in with a stored key (a test key pair, as in C3's tests); a removed passkey is refused.
- **server C3 tests:** extend the desk-passkey tests with a phone (`user_passkeys`) assertion that approves, and one of
  another user that is refused. The existing workstation cases stay unchanged.
- **web:**
  - `devices-page.test.tsx`: list, remove, empty/waiting/failed, policy saved and reloaded, quiet hours, test results,
    words;
  - `start-devices.test.tsx`: QR, polling to connected, expired → new code;
  - `pair-page.test.tsx`: the install offer shown or hidden by `isStandalone`, the failed state;
  - `service-worker.test.ts`: `test` targets only `/settings/devices` and posts nothing; the existing modes are
    unchanged;
  - `answer-from-notifications.test.tsx`: unchanged and green.
- **E2E (tester):**
  - Settings > Phones and watches and the QR code;
  - a second, mobile-emulated context with a CDP virtual authenticator opens the link, and the device appears in the
    first context;
  - a reused and an expired code fail;
  - switch the policy; Send a test.

  `e2e/tests/desk-notification-answers.spec.ts` keeps working: the answer-setting API shape only gains a field. If no
  Playwright browser is available, the tester says so.

## 9. Assumptions about the dependencies (revised against the landed code)

1. **C1:** `levelOf(row).level` in `queries/desk.ts`, used through C2's `isRoutine` / `directRefusal`. No new
   classifier.
2. **C2:** buttons in `pushActionsFor`; the direct path in `direct-answers.ts`; the worker's mode allowlist. C4 adds
   row 4, the `applyDeskAction` re-checks and the `test` mode.
3. **C2's switch** = the wrist policy, stored in `push_answer_settings`. `nothing` = `explicit === false` = Review only.
4. **"Phone added"** = C2's `phoneAddedFor`, with its body replaced by `kind IN ('phone','tablet')`.
5. **C3:** the flat `checkAssertion`. Phone passkeys join the five touch points in `desk-passkey.ts` (6.3), subject to
   the security review.

## 10. Risks

- **Security (needs a security review before merge):** the QR token is a sign-in transfer. Mitigations:
  - a 256-bit random token; only the hash is stored; it travels only in the fragment;
  - 5 minutes, single use, one open code, created only from a full session;
  - rate limits, and a UV-required passkey;
  - the new-device mail, and the computer shows "{name} is connected.";
  - Remove revokes the passkey and its sessions;
  - a passkey session is not fresh for step-up.

  A photographed code used within 5 minutes still gives a session. That is the accepted residual risk of
  scan-to-pair. The C3 extension (phone passkeys approve passkey items) is a separate point for the review (6.3).
- **Behaviour change for people who turned C2's switch off:** they move from confirm links to Review only. That is the
  card's AC for `nothing`. People who never touched the switch see no change.
- **Quiet hours now hold routine decisions** for people who already use quiet hours (today decisions ignore them).
  This is what W7 asks, and the help text says so.
- **`push_held` release depends on the 15 s scheduler.** If the server is down when quiet hours end, the next tick
  releases (rows survive restarts; rows older than 24 h are dropped).
- **iPhone:** Web Push works only in the installed app, which has its own cookies, so the phone must sign in again in
  the app with the passkey (the Login button). Synced passkeys keep the same credential id, so the subscription links
  to the pairing.

## 11. Rare cases (card thread, no backlog items)

- A phone without passkey support: pairing cannot finish. The person can still sign in with the password and turn on
  notifications the old way.
- A lost watch: remove the phone, or clear the watch row.
- A super-admin account pairing a phone: allowed; the session follows the normal super-admin checks.
- Several phones sharing one synced passkey: each subscription shows the same passkey, and removing one does not revoke
  the passkey while another uses it.
- The second `inQuietHours` in `ceo/notify.ts` (owner e-mail) stays as it is.
