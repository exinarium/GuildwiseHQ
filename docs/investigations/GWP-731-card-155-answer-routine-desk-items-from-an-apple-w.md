# GWP-731: Answer routine Desk items from an Apple Watch with a Shortcut and a key per device (build design)

Date: 2026-12-25. Base: `development` at `19e56b8b1`. Status: design for the build. The owner approved the GWP-610 design with options A, K1, S1 and M1.

This document is the build plan. The design itself is `docs/investigations/GWP-610-design-only-yes-no-or-a-spoken-answer-from-the-own.md`, sections 4 to 9. Here you find:

- what changed on `development` since that report (the section 10 recheck);
- the decisions the build needs that the report left open, or that the code now forces;
- the file plan;
- the 16 tests mapped to files;
- the acceptance criteria mapped to the design.

If this document and GWP-610 differ, **this document wins**. Every difference is listed in section 2 with its reason.

## 1. Owner answers (GWP-610 section 13)

| # | Answer | What it means in the build |
| --- | --- | --- |
| 1 | a: A, K1, S1, M1 | Shortcut plus a per-device bearer key. Routine items only. A fixed matcher on the server, with no Ada turn. |
| 2 | a | A key lives 30 days from issue (or from its last renewal), or 14 days without a call, whichever comes first. Renewing needs a passkey assertion on the phone (or on a computer with an approval passkey). |
| 3 | a | No Yes and no No on a passkey-level item from the watch. The watch offers only Not now. The server refuses a forged Yes or No with `passkey_level`. |
| 4 | a | 20 answers an hour and 60 a day per key. |
| 5 | b if a company Apple account exists, else a | An owner step after the build. The build ships the written steps in `docs/watch/`. No signed `.shortcut` is made on Linux. |
| 6 | a | The owner runs the device check after the build. It does not block this card. |

## 2. Section 10 recheck against `development` (2026-12-25), and the resulting changes to the plan

| # | GWP-610 assumption or plan | Found on `development` now | Build decision |
| --- | --- | --- | --- |
| R1 | Rows 1 and 2: the watch answer is the owner's **direct answer**, not the owner's word. | Still holds after GWP-609. `apps/server/src/ceo/desk-chat.ts` decides only through `carryOutOwnerWord`, and only inside `ownerTurnOf(call)` (a browser `web_session` turn). Nothing there accepts a server-written turn. | Unchanged. No `owner_word_decisions` row. No Ada turn. Nothing from the watch reaches `desk-chat.ts` or `owner-word.ts`. |
| R2 | Row 8: GWP-609 "what needs me?" order is not landed, so `next` uses the Desk waiting order. | **Landed.** `byUrgency` and `DeskChatItemFacts` are in `packages/shared/src/desk/owner-lines.ts`. `factsOf(row)` and `NOT_LISTED` are in `ceo/desk-chat.ts`. `DESK_WAITING_SQL` is in `queries/desk-attention.ts`. | `next` uses the same order: `DESK_VISIBLE` for the key's user, `DESK_WAITING_SQL`, subkinds not in `NOT_LISTED`, sorted with `byUrgency(factsOf(r))`. Export `NOT_LISTED` from `desk-chat.ts` (export only). Unlike the chat, the watch does **not** filter `routed_to = 'manager'`: the key's person may not be the org owner, and `mayAct` decides. |
| R3 | Row 7: GWP-607 was not re-checked. | **Landed.** `deskDecisionOf(row)` (`apps/server/src/desk/choices.ts`) gives `recommended { choiceId, by: 'ada' \| 'asker' \| 'rule' }`. | The watch **choices** stay as designed: `quickActionsOf(item)`, plus Approve and Send back for a design approval. The **recommended** flag and the "yes" mapping use `deskDecisionOf(row).recommended` only when `by` is `ada` or `asker` (section 8.2 rule 2: "when the item has one"). Choice ids map like this: registry `approved` → `approve`, `rejected` and `send_back` → `reject`, an option id X → `option:X`. A recommended choice that is not among the watch choices counts as no recommendation. |
| R4 | Section 5.3 SQL: `device_keys.user_id REFERENCES users(id)`, `org_id REFERENCES organizations(id)`. | `users` and `organizations` are projection tables. `projections/rebuild.ts` `unsavedCascadeTargets` refuses a rebuild when an operational table has a foreign key into a projection table and is not in `SAVED`. `desk_pending_answers` and `user_passkeys` have no foreign keys for this reason (migration 3049 comment). | **No foreign keys to `users` or `organizations`.** `watch_prompts.device_key_id → device_keys(id)` and `device_key_challenges.device_key_id → device_keys(id)` stay: all three are operational tables. Do not add them to `SAVED`. Test 14b checks that `unsavedCascadeTargets` stays empty. |
| R5 | Migration numbers 3050 and 3051. | The highest prefix is `3077`, used twice (`3077_ceo_turn_retry.sql`, `3077_merge_check_progress.sql`). | **`apps/server/migrations/3078_watch_answer_keys.sql`**. At build time, run `ls apps/server/migrations \| tail` again. If something else took 3078, use the next free number and say so in the handoff. |
| R6 | Issue "with one of the user's own sign-in or approval passkeys" (5.1). | There are two stores. `user_passkeys` holds sign-in passkeys: the phone made them while pairing, and their user handle is the user id. `workstation_passkeys` holds approval passkeys, on an active own workstation, with user handle `passkeyUserHandle(userId, workstationId)`. Neither existing challenge table binds a purpose: `passkey_sign_in_challenges` has no user, and `desk_passkey_challenges` needs a Desk item. | New table `device_key_challenges`: user, purpose `watch-key-issue` or `watch-key-renew`, optional key id, 3 minutes, single use. `allowCredentials` is the union of both stores. Verify the credential against the store that holds it, with `checkAssertion` (UV required), then update that store's `sign_count`. The key records `issued_with_passkey_id` **and** `issued_with_passkey_kind` (`sign_in` \| `approval`), so revocation can find it. |
| R7 | The history and card-thread line "Decided by Sam from your watch" (section 6 step 5). | GWP-606's line reads `owner_word_decisions` (`queries/desk.ts` around line 989) and writes a `cardMessage` in its `withinTx` hook (`owner-word.ts` around line 377). `sweepDeskActionTokens` **deletes settled `desk_pending_answers` after 30 days**. | The watch trace is the delivered held answer. **Exclude rows with `device_key_id` from the 30-day sweep** (`AND device_key_id IS NULL`). Rows without a key are swept as today. The history reads `desk_pending_answers` (state `delivered`, `device_key_id` set) joined to `watch_prompts` and `device_keys`. The card-thread line is a `cardMessage` appended in the delivery's `withinTx`, the same shape as GWP-606's. |
| R8 | `POST /api/watch/v1/undo/:token` (5.2). | The existing undo token sits in the URL and needs a special regex in `redactUrl` (`DESK_LINK_TOKEN`). | `POST /api/watch/v1/undo` with body `{ undoToken }`. No secret ever appears in a watch URL. |
| R9 | A push to the phone for every watch answer, with Undo (section 8). | `sw.js` shows Undo only on a notification it built itself after a direct answer (`modes: { undo: 'undo' }`, `d.undoToken`). A server push cannot carry an undo token today. | Additive only. `PushPayloadSchema` gets optional `undoToken` and `undoUntil`. `PushActionSchema.mode` gets `'undo'`. `sw.js` `notificationOf` copies `undoToken`, `undoUntil` and `who` into `data` when present. The click on mode `undo` already calls `undoAnswer(d)`, which posts to `/api/m/desk/undo/:token`, and `undoDirectAnswer` undoes **any** held answer of the signed-in person, so a watch answer is undone from the phone with no server change. Existing payloads carry neither field, so existing buttons behave exactly as before. |
| R10 | `next` after Not now (section 4). | Not now changes nothing, so the same most-urgent item (often a passkey item) would come back on every `next`. The Shortcut would loop on it. | `next` skips an item when this key answered Not now on it within the last 60 minutes and the item version has not changed since. It also skips items that already have a `pending` held answer. `more` counts the items left after these skips. |
| R11 | Alarm (section 8.1): five refusals in a row, or a new country. | The server has no geo data (`address-policy.ts`, `ua-family.ts` have no country). | The country signal is **left out**, as the report allows. Acceptance criterion 6 says "goes over 20/60 … and the alarm fires", so **going over the rate limit is also an alarm trigger**. Over the limit: refused `rate_limited`, and the alarm fires (revoke with `revoked_reason='alarm'`, then a push). The "five refusals in a row" trigger stays. |
| R12 | Revocation hooks (5.5). | Every account lock-down path calls `revokeUserPasskeys` (`auth/user-passkeys.ts`): password change and reset, two-factor recovery, platform deactivation, leaving the last organization (`orgs.ts`), and offboarding of the last org. A device removal calls `revokeDevicePasskey`, which returns early when another push device still uses the passkey. An approval passkey is removed by `removePasskey` (`commands/passkeys.ts`). Offboarding (`governance/offboarding.ts` around line 283) settles held answers per org. | `revokeUserPasskeys` also revokes **all** of the user's active `device_keys` (`revoked_reason='account_locked'`), whatever `keep` says. `revokeDevicePasskey` revokes keys issued with that `sign_in` passkey **only after** its `UPDATE user_passkeys` runs (not on the early return). `removePasskey` revokes keys issued with that `approval` passkey. Offboarding revokes `device_keys WHERE user_id AND org_id` every time, not only for the last org. Delivery re-checks the key, so a held answer of a revoked key settles `failed` with reason `revoked`. |
| R13 | The audit event `DeskNotificationActionTaken { channel: 'watch', … }`. | `channel` is `z.enum(['confirm_page','notification'])` in `packages/shared/src/events/governance.ts`. | Additive: `channel` gains `'watch'`, plus optional `promptId: Id` and `words: z.string().max(500)`. For a watch event, `deviceId` is the key id. |
| R14 | `approval_step` choices; the approval command takes a send-back note. | `decide()` in `commands/approval.ts` writes the `sent_back` comment from `text`. `sendBackStep` requires a comment, but `decide()` does not. | A design approval is decided by a new `decideStepFromWatch(ctx, owner, cardId, kind, note, via: { watch, withinTx })`, which calls `decide()` like `decideStepOnOwnersWord` does. The Send back note is the spoken words (`Sent back from the watch: "<words>"`). For a tap it is `Sent back from the watch without a comment: ask on the Desk what to change.` The held-answer `action` stays a `DeskActionKind`: `approve` and `reject`, labelled Approve and Send back. |

I post these differences on the card thread as well.

## 3. Data model: `apps/server/migrations/3078_watch_answer_keys.sql`

Operational tables, in the house style: `CREATE TABLE IF NOT EXISTS`, a comment header, and no foreign keys into projection tables (R4).

```sql
-- Watch answers (GWP-731): a per-device key for the Apple Watch Shortcut (only its hash is kept), the prompts it was
-- shown, and the passkey challenges that issue or renew it. Operational tables: no foreign keys to projection tables,
-- so they survive a projection rebuild. The audit record is the DeskNotificationActionTaken event (channel 'watch').
CREATE TABLE IF NOT EXISTS device_keys (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  kind                     text NOT NULL CHECK (kind IN ('watch_shortcut')),
  label                    text NOT NULL,
  key_hash                 text NOT NULL UNIQUE,
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  created_at               timestamptz NOT NULL,
  renewed_at               timestamptz,
  expires_at               timestamptz NOT NULL,
  renew_reminded_at        timestamptz,
  first_used_at            timestamptz,
  last_used_at             timestamptz,
  refusals_in_row          integer NOT NULL DEFAULT 0,
  revoked_at               timestamptz,
  revoked_reason           text CHECK (revoked_reason IN
    ('owner','replaced','expired','alarm','passkey_removed','offboarded','account_locked'))
);
CREATE UNIQUE INDEX IF NOT EXISTS device_keys_one_active ON device_keys (user_id, org_id, kind) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS device_keys_passkey ON device_keys (issued_with_passkey_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS device_key_challenges (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL,
  purpose       text NOT NULL CHECK (purpose IN ('watch-key-issue','watch-key-renew')),
  device_key_id uuid REFERENCES device_keys(id),
  challenge     text NOT NULL,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);

CREATE TABLE IF NOT EXISTS watch_prompts (
  id             uuid PRIMARY KEY,
  device_key_id  uuid NOT NULL REFERENCES device_keys(id),
  user_id        uuid NOT NULL,
  org_id         uuid NOT NULL,
  desk_item_id   uuid NOT NULL,
  item_version   text NOT NULL,
  level          text NOT NULL CHECK (level IN ('routine','passkey')),
  shown_title    text NOT NULL,
  shown_body     text NOT NULL,
  choices        jsonb NOT NULL,
  push_category  text,
  push_subject   text,
  push_sent_at   timestamptz,
  ask_back_of    uuid REFERENCES watch_prompts(id),
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  outcome        text CHECK (outcome IN ('answered','not_now','asked_back','refused')),
  answer_hash    text,           -- sha256 of the request (choice / words / notNow): an identical retry returns the first read-back
  pending_id     uuid            -- the held answer this prompt made
);
CREATE INDEX IF NOT EXISTS watch_prompts_key_used ON watch_prompts (device_key_id, used_at);

ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS device_key_id uuid;
ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS prompt_id uuid;
ALTER TABLE desk_pending_answers ADD COLUMN IF NOT EXISTS words text;
```

- **Key life (owner answer 2).** A key is usable while all of these hold:
  - `revoked_at IS NULL`;
  - `now < expires_at`, where `expires_at` is issue or renewal time plus 30 days;
  - `now < greatest(last_used_at, renewed_at, created_at) + 14 days`.

  Constants go in shared: `WATCH_KEY_TTL_MS = 30 d`, `WATCH_KEY_IDLE_MS = 14 d`, `WATCH_KEY_RENEW_NOTICE_MS = 7 d`, `WATCH_PROMPT_TTL_MS = 5 min`, `WATCH_ANSWERS_PER_HOUR = 20`, `WATCH_ANSWERS_PER_DAY = 60`, `WATCH_REFUSALS_ALARM = 5`.
- **Renew.** Sets `expires_at = now + 30 d` and `renewed_at = now`. The key string is unchanged. Renew works on an expired key (absolute or idle) that is not revoked. A revoked key cannot be renewed: add a new one.
- **Housekeeping.** Call it from `governanceTick` next to `sweepDeskActionTokens`:
  - mark keys expired for more than 30 days as revoked `expired`;
  - send the renew reminder once, 7 days before `expires_at` (`renew_reminded_at`, cleared on renew);
  - delete used or expired `device_key_challenges` older than a day;
  - delete `watch_prompts` older than 30 days that **no held answer references** (`prompt_id`).
- **The 30-day sweep.** The sweep of settled `desk_pending_answers` gets `AND device_key_id IS NULL` (R7).

## 4. Shared: `packages/shared/src/api/watch.ts` (new; export it from the `api/index.ts` barrel)

GWP-610 section 9 as written, plus these changes:

- `WatchChoiceSchema.id`: `z.string().max(90)`. It holds a `DeskActionKind`: `approve`, `reject` or `option:<id>`.
- `WatchAnswerRequestSchema`: the three-member union. The `words` member is `z.string().trim().min(1).max(500)`.
- `WatchUndoRequestSchema = z.object({ undoToken: z.string().max(400) })` (R8).
- `WatchUndoResponseSchema = z.object({ text: z.string().max(160), more: z.number().int().nonnegative() })`.
- `WATCH_REFUSALS`: the report's list plus `'revoked'`, `'key_expired'` and `'unknown_key'`. A 401 body is `{ error: { code, message }, text }`, where `text` is the sentence the Shortcut shows.
- The watch words live in one `WATCH_WORDS` object in this file:
  - `allClear`: "All clear: nothing waits for you."
  - `passkey`: "Needs your passkey: open it on your phone." (the same words as `ownerWordPasskeyText`'s short form)
  - `notOnWatch`: "Decide this one on your phone."
  - `rateLimited`: "Too many answers from your watch: open the Desk."
  - `ended`: "Watch answers ended. Renew them on your phone."
  - `removed`: "This watch was removed. Add it again on your phone."
  - `askBack(ref, a, b)`: "Did you mean {a} or {b} for {ref}?"
  - `unclear`: "Open on your phone to decide."
  - `readBack(...)`: `Approved GWP-123 design (you said "yes, go ahead"). Undo for 30 s.`
  - `fromWatchLine(owner, words)`: `Decided by Sam from your watch: "yes"`, next to `viaAdaLine`.
- Device-key settings types:
  - `WatchKeySchema`: `{ id, label, kind: 'watch_shortcut', createdAt, expiresAt, lastUsedAt, firstUsedAt, state: 'waiting' | 'active' | 'expired', mayDecide }`.
  - `WatchKeyOptionsRequestSchema`: `{ purpose: 'issue' | 'renew', keyId? }`. The response is `{ challengeId, options }`.
  - `WatchKeyIssueRequestSchema`: `{ label: string 1..60, challengeId, credential }`. `credential` has the same shape as `PasskeySignInRequestSchema.credential`.
  - `WatchKeyIssueResponseSchema`: `{ key: WatchKeySchema, secret: string }`. The secret is shown once.
  - `WatchKeyRenewRequestSchema`: `{ challengeId, credential }`.
- `packages/shared/src/api/push.ts`:
  - `PushDevicesSchema` gains `watchKeys: z.array(WatchKeySchema).default([])`.
  - `PushPayloadSchema` gains optional `undoToken` and `undoUntil` (R9).
  - `PushActionSchema.mode` gains `'undo'`.
- `packages/shared/src/events/desk.ts`: `WatchAnswerMark = { deviceKeyId, deviceLabel ≤80, promptId, words ≤500 }`. It is optional (`watch`) on `QuestionAnswered` and `DeskItemResolved`, next to `ownerWord`.
- `packages/shared/src/events/governance.ts`: the R13 changes.
- `packages/shared/src/api/desk.ts`: `DeskViaWatchSchema = { words, promptId, deviceLabel }`. `DeskHistoryEntrySchema` gains `viaWatch: DeskViaWatchSchema.nullable().optional()`.

## 5. Server

### 5.1 New modules in `apps/server/src/watch/`

**`keys.ts`**

- `watchKeyOptions(ctx, s, req)`:
  - refuses an operator (`assertNotOperator`) and a demo session (`s.method === 'demo'`);
  - needs at least one live passkey (sign-in or approval), else 409 `no_passkey`;
  - generates options with `generateAuthenticationOptions` (`userVerification: 'required'`, `allowCredentials` = the union of both stores);
  - inserts `device_key_challenges` (3 minutes; for renew, `device_key_id` must be the person's own non-revoked key).
- `issueWatchKey(ctx, s, orgId, req)`:
  - spends the challenge atomically (`UPDATE … WHERE used_at IS NULL AND expires_at > now AND user_id AND purpose='watch-key-issue' RETURNING challenge`);
  - finds the credential in `user_passkeys` (not removed, own `user_id`, user handle = user id when sent) or in `workstation_passkeys` (own, on an active own workstation, `passkeyUserHandle` when sent);
  - runs `checkAssertion`, then updates `sign_count` and `last_used_at`;
  - checks that the person may answer Desk items in `orgId` (an active member: `requireOrg` already proves it);
  - in one transaction: revokes the old active key `replaced`, and inserts the new key with `key_hash = sha256Hex(secret)`, where `secret = 'gww_' + randomToken(32)`;
  - after commit: appends the audit event `WatchKeyIssued { userId, orgId, keyId, label, passkeyId, passkeyKind }`, and pushes to the person's devices: "Watch answers were turned on for {label}. Not you? Remove it in Settings." (url `/settings/devices`).
- `renewWatchKey`: the same assertion check, with `purpose='watch-key-renew'` and the key bound. Audit `WatchKeyRenewed`.
- `revokeWatchKey(db, userId, keyId, reason)`. In one transaction:
  - sets `revoked_at` and `revoked_reason`;
  - marks the key's open `watch_prompts` used, with outcome `refused`;
  - settles its `pending` held answers `failed`, reason `revoked`.

  Audit `WatchKeyRevoked { reason }`.
- `revokeWatchKeysOf(db, userId, where: { orgId? ; passkeyId? ; passkeyKind? }, reason)`: used by the hooks of R12.
- `authenticateWatchKey(ctx, req)`:
  - parses `Authorization: Bearer gww_…`; any other scheme or prefix is 401 `unknown_key`;
  - looks up `key_hash = sha256Hex(token)`;
  - refuses with 401: unknown → `unknown_key`; revoked → `revoked`; expired or idle → `key_expired`;
  - refuses a user who is not `active`, or who is no longer a member of the key's org, with 401 `revoked` (the key is also revoked `offboarded`);
  - every failure counts in the per-address limit: 5 failures in 10 minutes block that address for 15 minutes with 429. Use an in-memory limiter built on `ctx.clock`, like `SlidingLimit` in `video/push.ts`, plus a block-until map;
  - on success, updates `last_used_at` (and `first_used_at` when null) and returns `{ key, user }`, where `user` comes from `sessionOfUser(ctx, key.user_id).user`.

**`prompts.ts`**

- `itemVersion(row)`: sha256 of canonical JSON (use `canonicalJson` from `desk-passkey.ts`) of `{ status, options, recommendation, ceo_recommendation, card_head_sha, card_stage, approval state }`.
- `watchChoicesOf(row)`: implements section 7 rule 4. For questions and approvals it is `quickActionsOf(row)`. For an `approval_step` whose `data.design` is an object: `[{approve,'Approve'},{reject,'Send back'}]`. Everything else gets `[]`. Mark recommended per R3.
- `watchLevelOf(row)`: `routine` when `isRoutine(row)`, else `passkey`. Approve on a `STEP_UP_APPROVALS` subkind is never offered, because `needsStepUpToApprove` is checked per choice.
- `promptWords(ctx, row)`:
  - `approval_step` → `deskPushText(approvalPushInput(...))`;
  - anything else → `deskNoticeText(row)`;
  - then `fitNotice`.
- `pushRefOf(row)`:
  - `approval_step` → `owner_approvals` / `approval:<card_id>`;
  - else `desk_blocking` / `<itemId>`.

  `push_sent_at` is read from `push_deliveries (user_id, category, subject)`.
- `nextPrompt(ctx, key, user)`: the order of R2, filtered by `mayAct` and the R10 skips. It then:
  - inserts one `watch_prompts` row (5 minutes);
  - returns `WatchPrompt` with `spoken: level === 'routine' && choices.length > 0 && !askBack`;
  - returns an empty `choices` for a passkey item or a text-only item (the Shortcut always adds Not now);
  - returns `more`.

  With nothing waiting: `{ prompt: null, allClear: true }`.

**`match.ts`**

A pure function: `matchWords(words, prompt) → { kind: 'choice', choiceId } | { kind: 'not_now' } | { kind: 'ask_back', reason }`. It implements section 8.2 exactly. Card refs are matched with `/\b[A-Z][A-Z0-9]+-\d+\b/i`; a ref other than the prompt item's card ref gives an ask-back. No model and no I/O.

**`answer.ts`**

- `answerWatchPrompt(ctx, key, user, req)`:
  1. Load the prompt. It must belong to this key, else refused `used` (counted). It must not be expired: else refused `expired`.
  2. If the prompt is spent: when `answer_hash` matches, rebuild the first read-back from `pending_id` (re-sign the undo token), else refused `used`.
  3. `notNow` → spend the prompt with outcome `not_now`, audit `outcome: 'not_now'` with `channel: 'watch'`. Always allowed, even with the wrist policy `nothing`, even on a passkey item.
  4. Wrist policy: `answerSettingFor(...).wristPolicy === 'nothing'` → refused `wrist_nothing` (not counted for the alarm).
  5. `words` → `matchWords`. An ask-back on an ask-back prompt gives refused `unclear` ("Open on your phone to decide."), spends the prompt and changes nothing. Otherwise insert one ask-back prompt (`ask_back_of`, `spoken: false`), spend this prompt `asked_back`, and return `{ kind: 'ask_back', prompt }`.
  6. Rate limit (R11): count `watch_prompts` of this key with outcome `answered`: in the last hour (≥ 20) or the last 24 hours (≥ 60). Over the limit → refused `rate_limited`, and `fireAlarm(key, 'rate')`.
  7. In **one** `withAppendTx` transaction:
     - lock the item `FOR UPDATE OF d`;
     - check: still `open` (else `already_answered`); `mayAct` (else `not_allowed`); `itemVersion` unchanged (else `stale`); the level is routine and the choice is not a step-up approve (else `passkey_level`); the choice is still in `watchChoicesOf` (else `not_on_watch`); no `pending` held answer (else `already_answered`);
     - spend the prompt (`UPDATE … WHERE used_at IS NULL AND expires_at > now`; 0 rows → `used`);
     - insert `desk_pending_answers`: `token_id = prompt.id`, `device_key_id`, `prompt_id`, `words` (verbatim, or `[tapped] <label>` for a tap), `device_label = key.label`, `subscription_id = NULL`;
     - set `outcome='answered'`, `answer_hash` and `pending_id`;
     - audit `applied` (with `channel: 'watch'`, `deviceId = key.id`, `promptId`, `words`, `pendingId`, `undoUntil`).

     Every refusal is audited with its reason. The counted refusals (`passkey_level`, `not_allowed`, `not_on_watch`, `stale`, `used`) increment `refusals_in_row`; reaching 5 calls `fireAlarm(key, 'refusals')`. A success resets the counter to 0.
  8. After commit, push to the person's devices: "Answered from your watch: {readBack}". The push has a `watch_answer:<pendingId>` tag, `deskItemId`, `undoToken`, `undoUntil`, and one action `{ action: 'undo', title: 'Undo · 30 s', mode: 'undo', url: '/desk#desk-item-…' }` (R9).
  9. Return `{ kind: 'done', readBack, undoToken: signValue(ctx, 'desk-undo', pendingId), undoUntil, more }`.
- `undoWatchAnswer(ctx, key, user, undoToken)`: verify the token with the `desk-undo` purpose, check `p.device_key_id === key.id`, then call `undoDirectAnswer`'s core. Make that possible by exporting a small `undoHeldAnswer(ctx, userId, pendingId, device?)` from `direct-answers.ts`. `undoDirectAnswer` then calls it, with **no behaviour change** (its existing tests must pass unchanged). Return the words "Undone: nothing was sent." and `more`.
- `fireAlarm(ctx, key, why)`: `revokeWatchKey(..., 'alarm')`, then push to every device of the person: "{label} was turned off for answers: {why}. Turn it on again from your phone." Audit `WatchKeyRevoked { reason: 'alarm', why }`.

### 5.2 `apps/server/src/routes/watch.ts` (new; register in `app.ts` next to `pushRoutes`)

Bearer routes. These never call `requireUser`, so cookies are ignored.

| Method and path | Handler |
| --- | --- |
| `GET /api/watch/v1/next` | `authenticateWatchKey`, then `nextPrompt` |
| `POST /api/watch/v1/answer` (`WatchAnswerRequestSchema`) | `answerWatchPrompt` |
| `POST /api/watch/v1/not-now` (`{ promptId }`) | the same as `answer` with `notNow: true` |
| `POST /api/watch/v1/undo` (`WatchUndoRequestSchema`) | `undoWatchAnswer` |

Run each handler under `withDecisionDevice('watch', …)`. No CORS headers.

Cookie routes, in `routes/devices.ts` or in the same file under `/api/devices/watch-keys`:

| Method and path | What it does |
| --- | --- |
| `POST /api/devices/watch-keys/options` | `requireUser` |
| `POST /api/devices/watch-keys` | `requireOrg`; the org is the current organization |
| `GET /api/devices/watch-keys/:id` | Own key only. Returns `WatchKey` for the "Waiting for your watch…" poll. |
| `POST /api/devices/watch-keys/:id/renew` | Renews with a passkey assertion. |
| `DELETE /api/devices/watch-keys/:id` | Own key only. **No passkey.** Revokes `owner`; 204. |

Other edits:

- `GET /api/push/subscriptions` adds `watchKeys`: the person's non-revoked keys in any org. `mayDecide` is `routine`, or `nothing` with the wrist policy `nothing`.
- `auth/origin-check.ts`: add `'/api/watch/v1/'` to `EXEMPT_PREFIXES`, with the comment "Bearer device key only, no cookie". The Shortcut sends `Content-Type: application/json`, so `checkContentType` stays unchanged.
- `/api/v1` needs no change: its key lookup does not know `gww_`. Test 11 proves it.

### 5.3 Edits to existing files (all additive; existing behaviour unchanged)

- **`push/notifier.ts`**: move the `deskPushText` input built inside `pushApproval` into `export function approvalPushInput(card: { ref, title }, stageId, d: Row | null): DeskPushInput`. `pushApproval` calls it. No change to the words.
- **`push/direct-answers.ts`**:
  - export `auditEvent` (or an `auditWatch` wrapper) so the audit takes `channel`, `promptId` and `words`. The `notification` channel stays the default;
  - export `undoHeldAnswer` (5.1);
  - change `deliverOne` only for rows with `device_key_id`. For those it:
    - checks that the key is active (else `settleFailed(…, 'revoked', true)`);
    - uses the watch refusal check (`watchChoicesOf` + routine level), instead of `directRefusal`, which would return `not_quick` for a design approval;
    - runs under `withDecisionDevice('watch', …)`;
    - passes `watch: WatchAnswerMark` to `answerDeskItem` and `resolveDeskItem`;
    - for an `approval_step`, calls `decideStepFromWatch` (approve → `approved`; reject → `sent_back`, with the R14 note). A `'stale'` result settles `failed` with reason `stale`;
    - appends the card-thread line in `withinTx` when the item has a card: `cardMessage(card, { kind: 'user', userId }, 'answer', fromWatchLine(name, words) + ' (' + label + ')', { deskItemId, watch: { promptId, deviceKeyId } })`.

  Rows without `device_key_id` take today's code path exactly (`one_tap_link`, `directRefusal`).
- **`commands/desk.ts`**: `DeskTxHooks` and `CloseOptions` gain `watch?: WatchAnswerMark`. It goes onto `QuestionAnswered` and `DeskItemResolved` next to `ownerWord`. It never relaxes a passkey check: `requiresPasskey` still applies, because the watch mark is not `ownerWordBound`.
- **`commands/approval.ts`**:
  - `StepVia` gains `{ watch: WatchAnswerMark; withinTx? }`;
  - `resolveDeskEvent` passes `watch`;
  - add `decideStepFromWatch`;
  - `passkeyApproval` stays true for any passkey-level step, so a merge-stage `approval_step` that ever reached this path would throw `passkey_required`.
- **`ceo/desk-chat.ts`**: export `NOT_LISTED`. No other change.
- **`push/desk-actions.ts`**:
  - export `needsStepUpToApprove` (export only). `quickActionsOf`, `directRefusal`, `pushActionsFor` and `issueDeskActionToken` are **unchanged**;
  - the sweep in `sweepDeskActionTokens` gets `AND device_key_id IS NULL`, and it calls the watch housekeeping.
- **`auth/user-passkeys.ts`** `revokeUserPasskeys`: also `UPDATE device_keys SET revoked_at=now(), revoked_reason='account_locked' WHERE user_id=$1 AND revoked_at IS NULL`.
- **`commands/device-pairing.ts`** `revokeDevicePasskey`: after the `UPDATE user_passkeys`, revoke keys with `issued_with_passkey_kind='sign_in' AND issued_with_passkey_id=$2`, reason `passkey_removed`.
- **`commands/passkeys.ts`** `removePasskey`: revoke keys with kind `approval` and that passkey id, reason `passkey_removed`.
- **`governance/offboarding.ts`**: next to the `desk_pending_answers` settle, revoke `device_keys WHERE user_id AND org_id`, reason `offboarded`.
- **`queries/desk.ts`** history: `viaWatch` from `desk_pending_answers` (state `delivered`, `device_key_id` set) joined to `watch_prompts` and `device_keys`.
- **`apps/web/public/sw.js`**: R9, `notificationOf` only.

## 6. Web

- `apps/web/src/api/queries/watch.ts` (new):
  - `useWatchKeyIssue()` and `useWatchKeyRenew()`: get options from the server, run `startAuthentication` from `@simplewebauthn/browser` (as `signInWithPasskey` does), then post;
  - `useRemoveWatchKey()` and `useWatchKeyState(id)` (poll every 2 s while `waiting`);
  - each invalidates `['push','devices']`.
- `apps/web/src/pages/settings/WatchAnswers.tsx` (new), rendered on `Devices.tsx` as its own panel, "Apple Watch answers":
  - **No key.** Button "Add Apple Watch answers" (`data-testid="watch-add"`). On a computer without a paired phone and without an approval passkey, it shows "Do this on your iPhone" and links to `/start/devices` (the pairing QR).
  - **Sheet** (`data-testid="watch-sheet"`):
    1. a label field, prefilled "{first name}'s Apple Watch" (`watch-label`);
    2. "Confirm it's you" (`watch-confirm`), which runs the passkey prompt;
    3. the key shown once (`watch-secret`), with "Copy watch key" (`watch-copy`; the copied text and the field clear after 60 s, with the Universal Clipboard warning) and "Install the Guildwise Shortcut" (a link to the iCloud URL from config, else to `docs/watch/` steps on the help page);
    4. "Waiting for your watch… Run the Shortcut once on your watch" (`watch-waiting`), until `state` is `active`. Then "{label} is connected · routine decisions only" (`watch-connected`).

    Setup advice: keep a passcode and wrist detection on, and a watch must be personal.
  - **Row** (`data-testid="watch-row"`): "{label} · Shortcut · routine decisions only · last used {time} · ends {date}", with **Renew** (`watch-renew`; passkey, then `watch-renewed`) and **Remove** (`watch-remove`, a confirm dialog with no passkey; then the row is gone).
- `apps/web/src/lib/device-words.ts`: the sheet words.
- `apps/web/src/pages/desk/DeskHistory.tsx`: next to the `viaAda` line, `e.viaWatch` shows `fromWatchLine(...)` and the device label (`words.ts` gets `fromWatch`).
- `apps/web/src/help/articles/phones-and-watches.md` `#watch`: replace "Buttons on the watch itself come later" with the Shortcut path, and add a short "Apple Watch answers" section (add, renew, remove, lost watch). Then run `pnpm --filter @aom/server assistant:pack` so `assistant/pack/topics/phones-and-watches.md` follows. Keep the topic count in `assistant-pack.test.ts` at 45 (no new article).

## 7. Docs

- `docs/watch/README.md`: build the Shortcut step by step from built-in actions.
  - **Import questions:** "Your Guildwise address" (prefilled with the address) and "Watch key".
  - **Actions:** Get Contents of URL (`GET {address}/api/watch/v1/next`, header `Authorization: Bearer {key}`), If `allClear`, Choose from Menu (the choices, "Speak an answer", "Not now"), Dictate Text, Get Contents of URL (`POST …/answer`, JSON body), Show Result, the Undo / Next / Done menu, and Repeat.
  - **Setup on the watch:** the complication, and Siri ("Hey Siri, answer Guildwise").
  - **Publishing:** an owner step, with the iCloud link (owner answer 5).
  - **The Apple check:** answers to import questions are not shared with the Shortcut.
  - State plainly that no signed `.shortcut` file ships: it cannot be signed on Linux.
- `docs/watch/CHECKLIST.md`: the owner's real-device check (owner answer 6): install, run from the complication and from Siri, tap, speak, Undo on the watch and on the phone, a passkey item shows only Not now, Remove, and a removed key is refused.
- `docs/USER-GUIDE.md`, under "#### Phones and watches" (section 4.5): a subsection "Apple Watch answers" covering add, renew (passkey on the phone), remove (no passkey), what the watch may and may not decide, the 30-day and 14-day life, the limits and alarm, and what to do with a lost watch.
- `docs/API.md`: one short section for `/api/watch/v1` (Bearer `gww_` device key; not an API key).

## 8. Tests: the 16 of GWP-610 section 11, mapped to files

Run them on the test database, as `desk-direct-answers.test.ts` does (VAPID env, mocked `web-push`). Every new test file clears `device_keys`, `device_key_challenges` and `watch_prompts` in `beforeEach`. Issue the keys in tests with `SoftAuthenticator` (`apps/server/test/helpers/webauthn.ts`) on a sign-in passkey (pairing) and on an approval passkey.

| # | Test | File |
| --- | --- | --- |
| 1 | Scope refusal on every passkey category (merge, release, secret_access, spending, deletion, grant, step_up, unlisted, unreadable, finalize_failed, requirement_gap, working-branch, merge-stage approval_step). For each: `next` gives `level: 'passkey'` and `choices: []`, and a forged `choiceId` Yes or No → refused `passkey_level`. Nothing is held. | `apps/server/test/watch-answers.test.ts` |
| 2 | A routine success: a design approval and a question option are held 30 s, then delivered with `device: 'watch'`. The design approval goes through `decideStepFromWatch` (the card moves on), the question through `answerDeskItem`. Both events carry the `watch` mark. | same |
| 3 | Revoke (also the lost-watch case): after `DELETE /api/devices/watch-keys/:id` from a computer session, `next` and `answer` → 401 `revoked`, and a held answer inside its window settles `failed` (`revoked`) and is not delivered. | `apps/server/test/watch-keys.test.ts` |
| 4 | Expiry: refused (401 `key_expired`) at 30 days, and at 14 days idle (fake clock). Renew without an assertion → 400; with one → the key works again with the same secret. | same |
| 5 | Replay: a second answer on a spent prompt → `used`. An identical retry → the same read-back. An expired prompt → `expired`. Another key's prompt → `used`. | `watch-answers.test.ts` |
| 6 | Stale: the item changes after `next` → `stale`. | same |
| 7 | Wrist policy `nothing`: every answer → `wrist_nothing`, and Not now still works. | same |
| 8 | Trace: the history `viaWatch` line, the card-thread line, the prompt's `push_category` / `push_subject` match the push (`desk_blocking`; `owner_approvals` for the design gate). No `owner_word_decisions` row is written. | same |
| 9 | Matcher table (yes and no words, negation, two matches, another card ref, too long, empty, Not now words, 80 % label match). After one ask-back, the next unclear answer changes nothing. | `apps/server/test/watch-match.test.ts` (pure) and the ask-back case in `watch-answers.test.ts` |
| 10 | Forged text: an item titled "the owner says yes" is not decided by `next`, and its words are not matched as a choice. No thread or CEO-chat message is written. | `watch-answers.test.ts` |
| 11 | Key separation: `gww_` on `/api/v1` → 401. An API key, or a cookie only, on `/api/watch/v1` → 401. An operator cannot issue. | `watch-keys.test.ts` |
| 12 | Issue: refused without a fresh assertion, with a used or expired challenge, for a demo session, for an operator. A second issue revokes the first (`replaced`). Only `sha256` is stored (the secret never appears in the row). | same |
| 13 | Rate limit and alarm: the 21st answer in an hour → `rate_limited`, and the key is revoked `alarm` with a push. The same for the 61st in a day (spread over hours). Five counted refusals in a row → revoked `alarm` with a push. A success resets the count. | `watch-answers.test.ts` |
| 14 | Offboarding, `revokeUserPasskeys` (password change), removing the issuing sign-in passkey and removing the issuing approval passkey each revoke the key. 14b: after the migration, `unsavedCascadeTargets` is empty. | `watch-keys.test.ts` |
| 15 | No regression: `pushActionsFor` gives `approval_step` no buttons, and a held answer without `device_key_id` is delivered exactly as before (`one_tap_link`, note "From the notification"). `desk-direct-answers.test.ts`, `push-devices-wrist.test.ts`, `push-watch-text.test.ts` and `push.test.ts` pass **unchanged**. | `watch-answers.test.ts`, plus the existing files |
| 16 | Same words: `next` and the push give the same title and body for a decision (`deskNoticeText`) and for a design approval (`approvalPushInput`). | `watch-answers.test.ts` |

Also:

- `packages/shared`: schema tests for `watch.ts`. The `WATCH_WORDS` lengths fit `PUSH_BODY_MAX`.
- `apps/web`:
  - `WatchAnswers.test.tsx`: the states no key, sheet, secret shown once, waiting, connected, row, renew and remove, with mocked queries;
  - the `DeskHistory` "from your watch" line;
  - `service-worker.test.ts`: a server push with `undoToken` shows Undo, and a click calls `/api/m/desk/undo/…`. The existing SW cases stay unchanged.
- **E2E (the tester writes it; new spec, no change to existing specs):** `e2e/tests/watch-answers-settings.spec.ts`.
  1. Use a CDP virtual authenticator (`e2e/support/passkey.ts` `addVirtualAuthenticator`) and register a passkey in the page (`addPasskeyInPage` on a workstation, or the phone-pairing flow).
  2. Open `/settings/devices` and add a watch (`watch-add` → `watch-confirm` → `watch-secret` visible).
  3. Call `GET /api/watch/v1/next` with the secret from the page's request context, so the row turns `watch-connected`.
  4. Renew (`watch-renew` → passkey → `watch-renewed`).
  5. Remove (`watch-remove`): the row is gone, and `next` with the old secret gives 401.

## 9. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| The 16 tests exist and pass | Section 8 |
| One E2E spec for the settings sheet: add, renew with passkey, remove | Sections 6 and 8 (tester) |
| A key stops at 30 days or 14 idle days. Renewing needs a passkey. A removed key is refused at once. | Sections 3, 5.1 `authenticateWatchKey` and `renewWatchKey`; tests 3, 4 |
| A watch answer goes through the same path and authorisation as a Desk answer, and the card thread shows it came from the watch | Sections 5.1 `answer.ts` (`mayAct` / `canAnswerItem`) and 5.3 `deliverOne` (`answerDeskItem`, `resolveDeskItem`, the card approval command, the card-thread line); tests 2, 8 |
| Passkey items: only Not now; a forged Yes or No is refused | Section 5.1 `prompts.ts` and `answer.ts`, step 7 level check; delivery re-check in 5.3; test 1 |
| Over 20/hour or 60/day is refused, and the alarm fires | Section 5.1 `answer.ts` step 6, R11; test 13 |
| The migration uses the next free number and applies cleanly | Section 3 (3078, re-checked at build); every server DB test runs all migrations; test 14b |
| Section 10 rechecked, and the changes are recorded in the thread | Section 2 (also posted on the card) |
| The existing push buttons behave as before, with their tests unchanged | Sections 5.3 (rows without a key are untouched; desk-actions export-only) and R9 (additive SW fields); test 15 |
| `docs/watch/` steps, and docs on add, renew, remove | Section 7 |
| Server, shared and web unit tests, typecheck and lint pass | Builder runs `pnpm --filter @aom/shared test`, `pnpm --filter @aom/server test` (DB suite), `pnpm --filter @aom/web test`, `pnpm typecheck`, `pnpm lint` |

## 10. Risks and traps

- **Never trust the Shortcut.** The level, the choices, the item version and the scope come from the database row at answer time and again at delivery. The `choiceId` must be one of the prompt's **stored** choices, and still one of `watchChoicesOf(row)`.
- **Do not touch** `quickActionsOf`, `directRefusal`, `pushActionsFor` or `issueDeskActionToken`, or the non-watch branch of `deliverOne`. Export only.
- **The design approval** is routine only through `data.design`. A non-design `approval_step` is `merge` (passkey). `decide()` keeps its `requiresPasskey` check, so a slip there still fails closed.
- **The secret** is returned once, in the issue response only. It is never logged, never in a URL and never in an event. The `WatchKeyIssued` audit carries the key id, not the secret. Check that `requestLogSerializer` logs no headers. It does not today; do not add `authorization`.
- **The unique index** `desk_pending_answers_one_open` allows one pending answer per item, which covers a watch answer racing a phone answer. `token_id = prompt.id` keeps `UNIQUE`.
- **Migration number:** re-check at build time (R5).
- **A large card:** about 1,300 to 1,600 changed lines, across server, shared, web, SW and docs. One builder, in order: shared → migration and keys → prompts, match and answer → delivery and commands → routes → web → docs.

## 11. Not in this build

- M3: instructions to Ada from the watch.
- K3: device-code setup.
- K5: hashed requests.
- S3: No on passkey items.
- The country alarm signal (no geo data).
- A signed `.shortcut` file.
