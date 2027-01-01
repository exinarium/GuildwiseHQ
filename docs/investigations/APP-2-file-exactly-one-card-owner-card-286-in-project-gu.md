# Phone key: read the Desk and chat with Ada as that person (design)

Status: design, waiting for approval before the build.
Base: `development` at `0cc58a535`.

## 1. The question

The companion app on a person's phone must show that person their own open Desk items and their own chat with Ada,
and must let them send Ada a text message, in one organization. The public API (`/api/v1`) does not fit: its keys
belong to an organization, act as an operator user, their text is outside content, and they have their own Ada
thread. The watch key (`gww_`) is the right pattern: one person, one organization, made with a passkey, only a hash
stored, revoked when the person goes.

This document fixes the credential, the pairing flow, every route with an example answer, the change feed contract,
the threats, the settings and the reuse, and maps each acceptance criterion to a test.

## 2. Findings (what the code does today)

| Area | What is there | What it means for the phone key |
| --- | --- | --- |
| Watch key, `apps/server/src/watch/keys.ts` | `gww_` + 32 random bytes, `sha256Hex` stored in `device_keys`; issue and renew need a fresh passkey assertion (`provePasskey`, challenge in `device_key_challenges`, 3 min, single use); 30 days absolute, 14 days idle; per-address block after 5 unknown keys; `revokeWatchKeysOf` called from offboarding, passkey removal and `revokeUserPasskeys`. | The model to follow. |
| `device_keys` table (migration 3079) | `kind CHECK (kind IN ('watch_shortcut'))`, unique live key per (user, org, kind). `watchKeysOf`, `sweepWatchKeys` (renew reminders "Watch answers end soon") and `authenticateWatchKey` read the table **without a kind filter**. | Putting phone keys in this table would change watch behaviour (the Settings watch list, renew pushes). Not allowed by the card. |
| Key prefixes | `gwo_` organization keys, `gwk_` blog keys (`api-keys/core.ts`), `gww_` watch keys, `gwpl_` desktop pairing link token. | The phone key needs a new, distinct prefix. |
| Pairing a phone for sign-in, `commands/device-pairing.ts` | 32-byte code, hash only, 5 min (`DEVICE_PAIRING_TTL_MS = 300_000`), one open code per person, spent atomically. Builds its URL with `new URL(publicOrigin).origin`, which **drops a path**. | Same shape for the phone code, but the QR must keep the path of the base address. |
| Base address | `config.publicOrigin` = `AOM_PUBLIC_ORIGIN` with trailing slashes removed; a path is kept as written. The server itself has no base-path prefix: a proxy that serves it under `/guildwise` strips the path. | The QR carries `publicOrigin` as is; the app joins `base + "/api/phone/v1/..."`. |
| Origin check, `auth/origin-check.ts` | Non-GET `/api/*` requests need an allowed `Origin`, except listed prefixes (`/api/v1/`, `/api/watch/v1/`, ...). | `/api/phone/v1/` must be added to `EXEMPT_PREFIXES` (Bearer only, no cookie read), or the app's POSTs fail with 403 `bad_origin`. |
| Ada chat | Only the organization **Owner** talks to Ada: `ceoChatThread` (`ceo/home.ts`) and the relay's `loadChatThread` refuse anyone else. The standing chat is `ceo.chatThreadId`. Messages are sent through the chat relay (`ChatRelay.send` → `sendCeo`, WebSocket errors, never thrown). | "The person's own chat with Ada" exists only for the Owner. For other members the phone says Ada is not available (section 5.5). |
| Owner turn authority | `CeoTurnQueued.source = 'web_session'` marks a turn typed in the browser. `owner-word.ts` refuses a Desk decision unless `source === 'web_session'`. The gateway (`ceo/gateway.ts`) refuses every write op in a key chat-only batch (`keyChatOnly`). | A phone message must start a turn with `source: 'phone'` and the gateway must treat it as chat-only, so a phone message never makes Ada act (card point 4). |
| Org-key Ada chat, `ceo/key-chat.ts` | The key's own thread, `created_by` = the key's operator user, messages carry `outside`. | Never reachable from the phone: the phone API has no thread id parameter and reads only the Owner's standing thread created by that person. |
| Desk visibility, `queries/desk.ts` | `DESK_VISIBLE`, `listDesk(db, userId, orgId, {status:'open'})` returns the web Desk order (waiting on you, pinned, blocking, affected cards, then oldest); `getDeskDto(db, userId, id)`. | The phone list and item use these with the key's person, plus `org_id = key org`. |
| Redaction | `deskLevelOf` (shared) gives `level: 'passkey'`; `keyMayCloseDeskItem` maps `grant`, `secret_access`, `step_up`, trusted tools to `security_approval`; `refusalOfDeskRow` treats a throw as `passkey_level`. `toDeskItem` still returns the full body of such items on `/api/v1`. | The phone needs its own, stricter DTO: a "sealed" item carries the title only (section 5.4). |
| Event cursor | `events.seq`; "the global append lock makes commit order equal seq order" (`eventstore/notifier.ts`), so a `seq` cursor never skips a late commit. `assertInReplayWindow` answers 410 `replay_window_passed`. `/api/v1/events/stream` is SSE with a 1 s pump, `: hb` every 25 s, 2 streams per key, 1 h max. | The phone feed uses `seq` as its cursor and the same stream shape. |
| Side-effect Desk closes | Besides the Desk events, the projections close or release items as a side effect of card events (`releaseDeskHolds`, `CardCancelled`); each such change appends `{eventSeq}` to `desk_items.attention_trail`. | The feed finds those items by `attention_trail` entries with the event's seq (section 5.6). |
| Ledger | Decision on APP-3 (the phone app): the phone shows the Desk in the order the server sends; the server should send the web Desk order and an urgency flag. | Done on the **phone** list (`/api/phone/v1/desk`), not on `/api/v1/desk`, which must stay unchanged (card constraint). |

## 3. Options compared

### 3.1 Where the key lives

| Option | For | Against |
| --- | --- | --- |
| A. Reuse `device_keys` with a new `kind` | One table; the column was meant for it. | CHECK constraint and unique index change; watch list, watch sweep/reminders and watch authentication read the table without a kind filter, so watch behaviour changes. Watch lifecycle (30-day absolute + passkey renew, one per org) differs from the phone's. |
| **B. A parallel `phone_keys` table and module (chosen)** | Watch tables and behaviour untouched; lifecycle fits the phone; a `device_kind` column leaves room for a second companion device. | Some code is parallel (auth function, limiter). |

### 3.2 Sharing code with the watch key

Shared (moved, not changed): the passkey proof. `credentialsOf` and the assertion part of `provePasskey` move to a new
`apps/server/src/auth/passkey-proof.ts`; each caller keeps spending its **own** challenge row (the watch in
`device_key_challenges`, the phone in `phone_key_challenges`) and passes the spent challenge string in. The 17
existing `watch-keys.test.ts` cases (refused passkey, spent/expired challenge, another person's passkey, sign-in and
approval kinds) prove the watch path unchanged. Also shared as they are: `randomToken`, `sha256Hex`,
`SlidingLimit` (`auth/limits.ts`), `keysetSorted`/`byPosition` are not needed (see 5.3), `assertInReplayWindow`,
`listDesk`/`getDeskDto`, `threadMessages`.

Parallel (copied pattern, own state): `authenticatePhoneKey` (like `authenticateWatchKey`), the per-address failure
block (own maps, so a watch block never blocks a phone and the reset functions stay separate), the SSE loop (like
`/api/v1/events/stream`, but its own limits and its own key check).

### 3.3 Ada chat from the phone

| Option | Verdict |
| --- | --- |
| A phone thread of its own (like the org-key chat) | Rejected: the card wants the person's own chat, shown in the web chat with a phone marker. |
| **The Owner's standing chat, turn marked `source: 'phone'`, chat-only (chosen)** | Same thread as the web; the web shows "From your phone"; Ada answers in words but cannot act on it. |
| The standing chat as a full owner turn | Rejected: a stolen key could make Ada deploy or decide Desk items, which breaks card point 4. |

### 3.4 Change feed

| Option | Verdict |
| --- | --- |
| A new change-log table written by the projections | Rejected for V1: every projector that touches `desk_items.status` would need a write. |
| **Read the event log by `seq` and map events to person-scoped changes at read time (chosen)** | No new writes; `seq` gives no gaps; visibility is checked against the person's current rights. |

## 4. Settings (shared constants, `packages/shared/src/api/phone.ts`)

Named like the watch constants in `packages/shared/src/api/watch.ts`; the server and the web import them, the docs name them.

| Name | Default | Notes |
| --- | --- | --- |
| `PHONE_KEY_PREFIX` | `'gwm_'` | "m" for mobile; differs from `gwo_`, `gwk_`, `gww_`, `gwpl_`. Full key: `gwm_` + `randomToken(32)` (43 base64url chars). |
| `PHONE_PAIRING_CODE_PREFIX` | `'gwmp_'` | A code is never mistaken for a key; `gwm_` never accepted as a code and vice versa. |
| `PHONE_PAIRING_TTL_MS` | `300_000` (5 min) | Same as `DEVICE_PAIRING_TTL_MS`. |
| `PHONE_KEY_CHALLENGE_TTL_MS` | `180_000` (3 min) | Same as `WATCH_KEY_CHALLENGE_TTL_MS`. |
| `PHONE_KEY_IDLE_MS` | `30 * DAY_MS` | Idle expiry: no request for this long and the key is refused. |
| `PHONE_KEY_MAX_AGE_MS` | `90 * DAY_MS` | Absolute end; the person pairs again. Bounds a silently copied key that keeps being used. |
| `PHONE_STREAM_HEARTBEAT_MS` | `25_000` | Must be ≤ 60 000; a unit test asserts it. |
| `PHONE_STREAM_RECHECK_MS` | `5_000` | How often an open stream re-reads its key (revoked, expired, person removed). |
| `PHONE_STREAM_MAX_MS` | `3_600_000` | The stream ends after an hour; the app reconnects with `Last-Event-ID`. |
| `PHONE_STREAMS_PER_KEY` | `2` | A third open stream: 429 `too_many_streams`. |
| `PHONE_REQUESTS_PER_MINUTE` | `120` | Per key, every phone route except `pair`. |
| `PHONE_ADA_MESSAGES_PER_HOUR` | `30` | Per key, `POST /ada/messages`. |
| `PHONE_PAIR_ATTEMPTS` / `PHONE_PAIR_WINDOW_MS` | `10` / `600_000` | Exchange attempts per address (success or not). |
| `PHONE_PAIRINGS_PER_HOUR` | `10` | Codes a person may create per hour. |
| `PHONE_KEY_FAIL_LIMIT` / window / block | `5` / 10 min / 15 min | Unknown or dead keys per address, then the address gets 429 (as the watch). |
| `PHONE_KEYS_PER_ORG` | `5` | Live phone keys per person and organization; the next pairing is refused 409 `too_many_phones`. |
| `PHONE_CHANGES_PAGE_MAX` | `200` | `limit` of `GET /changes`. |

## 5. The design

### 5.1 Data model (new migration, next free number after `3086_form_starts.sql`)

Operational tables, no foreign keys to projection tables (as `3079_watch_answer_keys.sql`, so a projection rebuild
never cascades into them; the watch test "the new tables cascade from no projection table" is copied for these).

```sql
CREATE TABLE IF NOT EXISTS phone_keys (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  device_kind              text NOT NULL DEFAULT 'phone' CHECK (device_kind IN ('phone')),
  label                    text NOT NULL,            -- the device name the app sent, max 60
  platform                 text CHECK (platform IN ('ios','android','other')),
  key_hash                 text NOT NULL UNIQUE,     -- sha256Hex of the full gwm_ key
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  pairing_id               uuid NOT NULL,
  created_at               timestamptz NOT NULL,
  expires_at               timestamptz NOT NULL,     -- created_at + PHONE_KEY_MAX_AGE_MS
  last_used_at             timestamptz,
  revoked_at               timestamptz,
  revoked_reason           text CHECK (revoked_reason IN
    ('owner','expired','passkey_removed','offboarded','account_locked'))
);
CREATE INDEX IF NOT EXISTS phone_keys_live ON phone_keys (user_id, org_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS phone_keys_passkey ON phone_keys (issued_with_passkey_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS phone_key_challenges (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, org_id uuid NOT NULL, challenge text NOT NULL,
  created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz
);

CREATE TABLE IF NOT EXISTS phone_pairings (
  id                       uuid PRIMARY KEY,
  user_id                  uuid NOT NULL,
  org_id                   uuid NOT NULL,
  code_hash                text NOT NULL UNIQUE,     -- sha256Hex of the full gwmp_ code
  issued_with_passkey_id   uuid NOT NULL,
  issued_with_passkey_kind text NOT NULL CHECK (issued_with_passkey_kind IN ('sign_in','approval')),
  created_at               timestamptz NOT NULL,
  expires_at               timestamptz NOT NULL,
  used_at                  timestamptz,
  ended_at                 timestamptz,              -- replaced by a newer code, or cancelled
  phone_key_id             uuid
);
CREATE INDEX IF NOT EXISTS phone_pairings_open ON phone_pairings (user_id) WHERE used_at IS NULL AND ended_at IS NULL;
```

`ceo_turns.source` is already a `text` column (3073); no migration is needed for the phone source.

Events (additive, in `packages/shared/src/events/governance.ts` next to `WatchKeyIssued`): `PhoneKeyIssued`
`{userId, orgId, keyId, label, platform?, passkeyId, passkeyKind}` and `PhoneKeyRevoked`
`{userId, orgId, keyId, reason, why?}`, on `streamId.user(userId)`, scope `orgScope(orgId)`. Never the key or the code.

### 5.2 Server modules and files

| File | Change |
| --- | --- |
| `apps/server/src/auth/passkey-proof.ts` (new) | `passkeyCredentialsOf(db, userId)` and `checkPersonPasskey(ctx, userId, challenge, credential, logLabel)` → `PasskeyHit`, moved from `watch/keys.ts` without behaviour change. |
| `apps/server/src/watch/keys.ts` | `provePasskey` keeps its challenge `UPDATE … RETURNING challenge` and calls `checkPersonPasskey`. Nothing else changes. |
| `apps/server/src/phone/keys.ts` (new) | `phoneKeyOptions`, `createPhonePairing`, `phonePairingState`, `cancelPhonePairing`, `exchangePhonePairing`, `phoneKeysOf`, `removePhoneKey`, `revokePhoneKey`, `revokePhoneKeysOf(db, userId, where, reason, at)`, `authenticatePhoneKey`, `sweepPhoneKeys`, `phoneKeyDto`, `PhoneKeyRefused`, `resetPhoneLimits` (tests). |
| `apps/server/src/phone/desk.ts` (new) | `phoneDeskList`, `phoneDeskItem`, `toPhoneDeskItem` (sealing, 5.4). |
| `apps/server/src/phone/ada.ts` (new) | `phoneAdaState`, `phoneAdaMessages`, `sendPhoneAdaMessage`. |
| `apps/server/src/phone/changes.ts` (new) | `phoneChanges(db, key, afterSeq, limit)` → `{changes, scannedTo, more}` (5.6). |
| `apps/server/src/phone/streams.ts` (new) | Open-stream registry: `registerPhoneStream(keyId, close)`, `closePhoneStreams(keyIds)`. |
| `apps/server/src/routes/phone.ts` (new) | `phoneRoutes(ctx)`: the `/api/phone/v1/*` routes and the `/api/devices/phone-keys*` Settings routes. |
| `apps/server/src/app.ts` | `await app.register(phoneRoutes(ctx))` right after `watchRoutes(ctx)`. |
| `apps/server/src/auth/origin-check.ts` | Add `'/api/phone/v1/'` to `EXEMPT_PREFIXES` with the same comment style ("Bearer phone key only, no cookie"). |
| `apps/server/src/chat/relay.ts` | `sendCeo` takes an origin (`{source:'web_session'}` or `{source:'phone', phoneKeyId}`) and returns a result instead of only telling the socket; `send` (browser) keeps its behaviour; new `sendFromPhone(userId, threadId, {body, clientMsgId, phoneKeyId})` returns `{messageId, turnId, queued}` or `{reason}`. The retry path (`source` copy near line 1143) carries `'phone'` too. |
| `packages/shared/src/events/ceo.ts` | `CeoTurnQueued.source: z.enum(['web_session','phone']).optional()` (additive). |
| `apps/server/src/ceo/gateway.ts` | `ceoCallContext`: an owner turn whose `turn.source === 'phone'` gets `origin.phoneChatOnly = true`. `ceoRpc`: `if (origin.phoneChatOnly && writes)` refuse with "this message came from the owner's phone: answer it in words. To act, the owner asks in Guildwise". |
| `apps/server/src/ceo/owner-word.ts` | `ownerTurnOf` returns null for `origin.phoneChatOnly` (the `source !== 'web_session'` check already refuses the owner's word; this also stops `desk present`). |
| `apps/server/src/auth/user-passkeys.ts` | `revokeUserPasskeys` also calls `revokePhoneKeysOf(db, userId, {}, 'account_locked')` (covers password change and reset, two-factor recovery, deactivation, leaving the last organization). |
| `apps/server/src/governance/offboarding.ts` | Next to line 292: `revokePhoneKeysOf(tx, userId, { orgId }, 'offboarded')` (every offboarding, not only the last organization). |
| `apps/server/src/commands/device-pairing.ts` | `revokeDevicePasskey`: also `revokePhoneKeysOf(db, userId, { passkeyId, passkeyKind: 'sign_in' }, 'passkey_removed', at)`. |
| `apps/server/src/commands/passkeys.ts` | Approval passkey removal (near line 334): the same with `'approval'`. |
| `apps/server/src/push/desk-actions.ts` | After `sweepWatchKeys(ctx)`: `await sweepPhoneKeys(ctx)`. |
| `packages/shared/src/api/phone.ts` (new) | Constants (section 4), zod schemas and types of every request and answer in 5.3, `PhoneKeySchema`, `phonePairingPayload(base, code)` and `parsePhonePairingPayload`. Exported from the package index like `watch.ts`. |
| `apps/web/src/api/queries/phone.ts` (new) | Hooks like `queries/watch.ts` (passkey proof with `purpose` options, create pairing, poll state, list, remove). |
| `apps/web/src/pages/settings/PhoneKeys.tsx` (new) + `Devices.tsx` | A "Guildwise app on your phone" panel in Settings > Phones and watches (`/settings/devices`): list, remove, "Connect a phone" sheet. |
| `apps/web/src/components/chat/MessageList.tsx` | `UserBubble` gets `fromPhone={m.data.via === 'phone'}` and shows a small "From your phone" marker (phone icon + text, not colour only). |
| `docs/API.md` | New section "Phone app (`/api/phone/v1`)" (5.9). |

Passkey proof for the phone accepts the same passkeys as the watch (a sign-in passkey of a paired phone or an approval
passkey of a computer, user verification required). Removing the passkey that made a phone key revokes that key
(`passkey_removed`), as for the watch: the key is only as trusted as the proof that made it.

### 5.3 Routes with example answers

All `/api/phone/v1/*` routes: `Authorization: Bearer gwm_…` only (cookies, API keys and watch keys are never read),
JSON, no CORS headers, `cache-control: no-store`, never a secret in a URL. Errors use the server's normal shape
`{ "error": { "code", "message", "details"? } }`. The app builds every URL as `base + path`, where `base` is the QR's
base address without a trailing slash (it may contain a path, for example `https://host/guildwise`).

#### Settings side (cookie session, signed-in person, current organization)

`POST /api/devices/phone-keys/options` body `{}` → 200

```json
{ "challengeId": "5e0c…", "options": { "challenge": "…", "rpId": "guildwise.example", "allowCredentials": [ … ], "userVerification": "required", "timeout": 120000 } }
```

409 `no_passkey` when the person has no passkey ("add your phone or an approval passkey first"); 403 for a demo or
operator session.

`POST /api/devices/phone-keys/pairings` body `{ "challengeId": "5e0c…", "credential": { … } }` → 201

```json
{
  "pairingId": "0a6f1c2e-…",
  "base": "https://host/guildwise",
  "code": "gwmp_Qm9vbGVhbi1yYW5kb20tMzItYnl0ZXMtYmFzZTY0dXJs",
  "qr": "guildwise://pair?v=1&base=https%3A%2F%2Fhost%2Fguildwise&code=gwmp_Qm9vbGVhbi1yYW5kb20tMzItYnl0ZXMtYmFzZTY0dXJs",
  "expiresAt": "2027-01-01T10:05:00.000Z"
}
```

The passkey check spends the challenge first; a failed check is 400 `passkey_invalid` and no code is made. A new code
ends the person's open ones. 429 `rate_limited` after `PHONE_PAIRINGS_PER_HOUR`; 409 `too_many_phones` at
`PHONE_KEYS_PER_ORG`. The code is returned here only (the page shows it, then forgets it when the sheet closes). `base`
is `config.publicOrigin` as configured (never `new URL(...).origin`).

`GET /api/devices/phone-keys/pairings/{pairingId}` → 200 (own pairings only, else 404)

```json
{ "state": "paired", "phone": { "id": "8d2b…", "label": "Pieter's iPhone", "platform": "ios", "organization": { "id": "…", "name": "Acme" }, "createdAt": "2027-01-01T10:01:12.000Z", "lastUsedAt": "2027-01-01T10:01:13.000Z", "expiresAt": "2027-04-01T10:01:12.000Z", "state": "active" } }
```

`state` is `waiting`, `paired` (with `phone`) or `expired` (expired or cancelled). Polled every 2 s by the sheet.

`DELETE /api/devices/phone-keys/pairings/{pairingId}` → 204 (cancel an open code).

`GET /api/devices/phone-keys` → 200, the person's live phone keys in every organization, newest first:

```json
{ "phones": [ { "id": "8d2b…", "label": "Pieter's iPhone", "platform": "ios", "organization": { "id": "…", "name": "Acme" }, "createdAt": "2027-01-01T10:01:12.000Z", "lastUsedAt": "2027-01-03T07:40:00.000Z", "expiresAt": "2027-02-02T07:40:00.000Z", "state": "active" } ] }
```

`expiresAt` is the earlier of the absolute end and `lastUsedAt + PHONE_KEY_IDLE_MS`; `state` is `active` or `expired`.

`DELETE /api/devices/phone-keys/{id}` → 204. Own keys only (another person's id is 404). No passkey needed (a lost
phone must be removable from any signed-in device). Open streams of the key close at once.

#### Phone side

`POST /api/phone/v1/pair` (no key) body

```json
{ "code": "gwmp_Qm9v…", "deviceName": "Pieter's iPhone", "platform": "ios" }
```

→ 201 (the only answer that ever holds the key)

```json
{
  "key": "gwm_V2hhdGV2ZXItcmFuZG9tLTMyLWJ5dGVzLWJhc2U2NHVybA",
  "keyId": "8d2b…",
  "person": { "id": "3f1e…", "displayName": "Pieter Jordaan" },
  "organization": { "id": "7c44…", "name": "Acme" },
  "expiresAt": "2027-04-01T10:01:12.000Z",
  "idleDays": 30,
  "apiPath": "/api/phone/v1"
}
```

One `UPDATE phone_pairings SET used_at=$now, phone_key_id=$id WHERE code_hash=$1 AND used_at IS NULL AND ended_at
IS NULL AND expires_at > $now RETURNING *` in the same transaction as the key insert, so two racing exchanges give one
key. Then the same checks as authentication (person active, not an operator, still a member, passkey not removed,
under `PHONE_KEYS_PER_ORG`). Any failure, whatever the cause (unknown, used, expired, cancelled, person removed,
wrong prefix), is the same 401:

```json
{ "error": { "code": "pairing_refused", "message": "This code does not work. Make a new one in Guildwise, Settings > Phones and watches." } }
```

Over `PHONE_PAIR_ATTEMPTS` per address: 429 `rate_limited` with `Retry-After`. After success the person's devices get
a push: "A phone was connected: Pieter's iPhone. Not you? Remove it in Settings." (`url: /settings/devices`).

`GET /api/phone/v1/me` → 200

```json
{
  "person": { "id": "3f1e…", "displayName": "Pieter Jordaan" },
  "organization": { "id": "7c44…", "name": "Acme", "role": "owner" },
  "otherOrganizations": [ { "id": "91aa…", "name": "Side project" } ],
  "key": { "id": "8d2b…", "label": "Pieter's iPhone", "createdAt": "2027-01-01T10:01:12.000Z", "expiresAt": "2027-02-02T07:40:00.000Z" },
  "ada": { "available": true, "name": "Ada" },
  "changesCursor": "184467",
  "limits": { "heartbeatSeconds": 25, "requestsPerMinute": 120, "adaMessagesPerHour": 30 }
}
```

`otherOrganizations`: id and name only of the person's other active memberships (so the app can offer "connect
another organization"); no role, counts or data. `ada.available` is false with `reason: "owner_only"` for a
non-Owner, `"ada_off"` when Ada is not switched on. `changesCursor` is the current head `seq` (see 5.6).

`GET /api/phone/v1/desk?cursor=&limit=` (`limit` 1–100, default 50) → 200

```json
{
  "data": [
    {
      "id": "b2d4…", "kind": "question", "subkind": null,
      "title": "Which database for the reporting service?",
      "body": "The builder needs a choice before it continues…", "bodyTruncated": false,
      "options": [ { "id": "o1", "label": "Postgres", "recommended": true }, { "id": "o2", "label": "SQLite", "recommended": false } ],
      "level": "routine", "levelText": "You can decide this",
      "project": { "id": "e0f1…", "key": "APP" }, "cardRef": "APP-7",
      "status": "open", "createdAt": "2027-01-01T08:12:00.000Z",
      "urgency": { "waitingOnYou": true, "pinned": false, "blocking": true, "affectedCards": 2 },
      "sealed": false, "openInGuildwise": { "text": "Answer it in Guildwise.", "path": "/desk?item=b2d4…" }
    },
    {
      "id": "c9e0…", "kind": "approval", "subkind": "secret_access",
      "title": "Allow the builder to read the STRIPE secret",
      "level": "passkey", "levelText": "Needs your passkey",
      "project": { "id": "e0f1…", "key": "APP" }, "cardRef": "APP-9",
      "status": "open", "createdAt": "2027-01-01T07:55:00.000Z",
      "urgency": { "waitingOnYou": true, "pinned": false, "blocking": true, "affectedCards": 1 },
      "sealed": true, "openInGuildwise": { "text": "This needs your passkey: open it in Guildwise.", "path": "/desk?item=c9e0…" }
    }
  ],
  "nextCursor": "eyJ3IjoxLCJwIjowLCJiIjox…",
  "counts": { "open": 7, "waitingOnYou": 4 }
}
```

Order: exactly the web Desk's open order from `listDesk` (waiting on you, pinned, blocking, affected cards, then
oldest). The cursor is opaque base64url JSON of the last item's sort tuple plus id; the next page holds the items that
sort strictly after it, so a closed item between pages never causes a skip or a repeat. A sealed item has no `body`,
`bodyTruncated` or `options`. `openInGuildwise.path` is relative to the base address. There is never a `data` field and
never an answer action (the app shows options as information).

`GET /api/phone/v1/desk/{itemId}` → 200 one `PhoneDeskItem` (open or closed; a closed item adds
`"closedAt"` and `"outcome": "answered" | "dismissed" | "closed_by_system"`, no answer text). An id that does not exist,
belongs to another organization, or that the person cannot see in the web Desk: 404
`{ "error": { "code": "desk_item_not_found", "message": "desk item not found" } }` (the same answer for all three).

`GET /api/phone/v1/ada/messages?before=&limit=` (`limit` 1–100, default 30) → 200, oldest first:

```json
{
  "threadId": "4aa1…",
  "data": [
    { "id": "m1…", "author": "you", "text": "How is APP-7 doing?", "createdAt": "2027-01-01T09:00:00.000Z", "fromPhone": true, "queued": false },
    { "id": "m2…", "author": "ada", "authorName": "Ada", "text": "APP-7 is in review; one question waits on you.", "createdAt": "2027-01-01T09:00:40.000Z" }
  ],
  "olderCursor": "m1…"
}
```

Only the Owner's standing thread (`ceo.chatThreadId`) and only when it was created by the key's person; only
`kind = 'chat'` messages by the person (`author: "you"`) or the agent (`author: "ada"`); system messages, Desk-turn
blocks and the stored `data` are never sent. `before` is a message id of that thread (the web's `beforeId` paging);
`olderCursor` is null at the start. No thread yet: `{ "threadId": null, "data": [], "olderCursor": null }`. A
non-Owner: 403 `ada_owner_only` ("Only the organization's Owner chats with <CEO name>.", the name the organization
gave its CEO agent, as every error of this chat does).

`POST /api/phone/v1/ada/messages` body `{ "text": "What needs me today?", "clientMsgId": "2d0f…uuid" }` (`text` 1 to
the web chat's message limit) → 202

```json
{ "message": { "id": "m3…", "author": "you", "text": "What needs me today?", "createdAt": "2027-01-01T09:05:00.000Z", "fromPhone": true, "queued": false }, "queued": false }
```

Stored through the relay (`sendFromPhone`) in the standing thread with `data.via = "phone"` and `data.phoneKeyId`,
turn source `phone` (chat-only, 5.5). Same `clientMsgId` again: 200 with the stored message, no second turn (a retry
after a lost answer never doubles). `queued: true` when Ada's computer is offline (the message waits, as on the web).
Errors: 403 `ada_owner_only`, 409 `ada_off`, 409 `ada_busy` (a turn is running; try again after the answer), 429
`rate_limited` over `PHONE_ADA_MESSAGES_PER_HOUR`, 400 `validation_error`.

`GET /api/phone/v1/changes?after=&limit=` (`after` required, a seq; `limit` 1–200, default 100) → 200

```json
{
  "data": [
    { "id": "184470:b2d4…", "seq": 184470, "type": "desk.item_opened", "at": "2027-01-01T09:10:00.000Z", "deskItemId": "b2d4…", "title": "Which database for the reporting service?", "sealed": false },
    { "id": "184475:c9e0…", "seq": 184475, "type": "desk.item_closed", "at": "2027-01-01T09:11:30.000Z", "deskItemId": "c9e0…" },
    { "id": "184481:m2…", "seq": 184481, "type": "ada.answer", "at": "2027-01-01T09:12:05.000Z", "messageId": "m2…", "threadId": "4aa1…" }
  ],
  "nextCursor": "184490"
}
```

`nextCursor` is the last seq looked at (matching or not; it only moves forward), never null; the app stores it and
sends it as `after` next time. 410 `replay_window_passed` when `after` is older than the replay window (the same check
as `/api/v1/events`): the app reloads `/me`, `/desk` and `/ada/messages` and continues from the new `changesCursor`.

`GET /api/phone/v1/changes/stream?after=` or header `Last-Event-ID` → `200 text/event-stream`:

```
id: 184470
event: desk.item_opened
data: {"id":"184470:b2d4…","seq":184470,"type":"desk.item_opened",…}

: hb

```

`id` is the seq of the change, so `Last-Event-ID` resumes after it. Heartbeat `: hb` every
`PHONE_STREAM_HEARTBEAT_MS`. The stream ends (the server closes it) when the key is removed (at once in this process
through the stream registry, otherwise within `PHONE_STREAM_RECHECK_MS`), expires, the person is removed, or after
`PHONE_STREAM_MAX_MS`. A third stream on one key: 429 `too_many_streams`.

Any other method on `/api/phone/v1/*` (for example `POST /api/phone/v1/desk/{id}/answer`): 405

```json
{ "error": { "code": "read_only", "message": "The phone app can read the Desk and send chat messages. Open Guildwise to do this." } }
```

Key errors on every key route (401, the app shows `message`):

| Code | When |
| --- | --- |
| `unknown_key` | No `gwm_` bearer, wrong prefix, unknown hash. |
| `key_revoked` | Removed, or the person or membership is gone (the key is revoked `offboarded` on that request). |
| `key_expired` | Past `PHONE_KEY_IDLE_MS` without use, or past `expires_at`. |

429 `too_many` after `PHONE_KEY_FAIL_LIMIT` dead keys from one address; 429 `rate_limited` with `Retry-After` over
`PHONE_REQUESTS_PER_MINUTE` for one key.

### 5.4 Sealed Desk items (secrets and passkey items)

`toPhoneDeskItem` seals an item (title, kind, level, project, card, dates and urgency only; no body, no options, no
data) when any of these holds, read from the server's own row:

1. `deskLevelOf(facts).level === 'passkey'` (needs the passkey to act);
2. `keyMayCloseDeskItem(facts, ALL_SCOPES) === 'security_approval'` (grants, secret access, step-up, trusted tools);
3. the classifier throws (an unreadable item is treated as a passkey item, as `refusalOfDeskRow` does);
4. the item has no project (organization-level items: DevOps, vault, workstation; they may name machines or secrets).

The text is "This needs your passkey: open it in Guildwise." for 1–3 and "Open it in Guildwise." for 4. Non-sealed
bodies are cut to the public limit (`PUBLIC_BODY_MAX`, `bodyTruncated`). The phone DTO is a whitelist: no field of
`DeskItemDto` is passed through as is. The change feed carries `title` and `sealed` only.

### 5.5 Ada chat from the phone: chat-only turns

- Sending: `sendPhoneAdaMessage` checks the person is the Owner (`orgRoleOf === 'owner'`), Ada is on, gets the
  standing thread with `ceoChatThread(ctx, user, orgId)` (as the web's `POST /api/ceo/chat`), dedupes on
  `clientMsgId` within the thread (`data->>'clientMsgId'` of the person's messages), then calls
  `ctx.services.chat.sendFromPhone`. The relay re-checks every right (`loadChatThread`), so the Owner check also holds
  there.
- The message: `ThreadMessagePosted` with `data: { clientMsgId, turnId, via: 'phone', phoneKeyId, queued? }`; the turn:
  `CeoTurnQueued` with `source: 'phone'`.
- The gateway gives such a turn `origin.phoneChatOnly`: every write op (`WRITE_OPS`, `desk_chat` other than
  `waiting`) is refused, `ownerTurnOf` returns null, and `owner-word` already refuses because the source is not
  `web_session`. Ada answers in words; the reply is a normal agent message in the same thread, which the web shows and
  the feed reports as `ada.answer`.
- The web chat shows the marker from `data.via === 'phone'` (the `threadMessages` DTO already passes `data`).

### 5.6 Change feed contract

Cursor: `events.seq` (commit order equals seq order, so no late commit is skipped). `phoneChanges(key, after, limit)`:

1. Read events `WHERE seq > $after AND org_id = key.org AND type = ANY($TYPES) ORDER BY seq LIMIT limit+1`, and
   `scannedTo` = the last seq read, or the head when the page is not full (as `visiblePublicEvents`).
2. Map each event (table below). Items are checked **now** against the person: `DESK_VISIBLE` with the key's person,
   `org_id = key org`. Not visible: nothing is emitted (no leak of another person's or project's items).
3. Side-effect closes: for events with a `cardId`, also the person-visible items of that card whose
   `attention_trail` holds an entry with `eventSeq = seq` and `kind IN ('closed','released')` → `desk.item_closed`.
4. Ada: `ThreadMessagePosted` whose `threadId` is a chat thread created by the person with the org's current CEO agent,
   and only when the person is the Owner: `authorKind = 'agent'` → `ada.answer`; `authorKind = 'user'` →
   `ada.message_sent` (so a message typed on the web appears on the phone). Org-key threads are never matched.
5. One change per (seq, item): `id = "<seq>:<deskItemId|messageId>"`. A resume with `after = <last seq>` returns only
   seqs above it, so nothing is delivered twice and nothing between is skipped.

| Event | Change |
| --- | --- |
| `QuestionRaised`, `DeskItemCreated` (routed to the manager, triage not pending) | `desk.item_opened` |
| `DeskItemTriaged` outcome `passed` or `released`, `QuestionEscalated` to the manager, `DeskItemRestored`, `QuestionReopened` | `desk.item_opened` (only when the item is open and routed to the manager now) |
| `QuestionAnswered`, `DeskItemResolved`, `QuestionMerged` (the duplicate), `DeskItemTriaged` outcome `dismissed`/`merged` | `desk.item_closed` |
| `DeskItemUpdated`, `DeskItemRepeated`, `QuestionMerged` (the survivor), `CeoDecisionRecorded` | `desk.item_updated` |
| Any card event with an `attention_trail` entry at this seq (`CardCancelled`, hold releases) | `desk.item_closed` |
| `ThreadMessagePosted` in the person's Ada thread | `ada.answer` / `ada.message_sent` |

A guard unit test lists every projector in `apps/server/src/projections/*.ts` that writes `desk_items.status` or
`triage` and asserts its event type is in the mapping or produces an `attention_trail` entry with `eventSeq`, so a new
closing path cannot silently miss the feed.

Start-up contract for the app: `GET /me` (take `changesCursor`) → `GET /desk` → `GET /ada/messages` → stream from
`changesCursor`. Taking the cursor first means a change between the reads is delivered again at worst, never missed.

### 5.7 Lifecycle and revocation

- Authenticate (`authenticatePhoneKey`): address blocked → 429; parse `Bearer gwm_…` (length ≤ 200) → hash lookup →
  revoked → 401 `key_revoked`; `now ≥ min(expires_at, max(created_at, last_used_at) + PHONE_KEY_IDLE_MS)` → 401
  `key_expired`; person not active, an operator, or no longer a member of `org_id` → revoke `offboarded`, 401
  `key_revoked`; then per-key rate limit; then `last_used_at = now` when it is null or older than 60 s (one write a
  minute, not one per request). Returns `{ key, user }` (`sessionOfUser`).
- Remove in Settings → `revokePhoneKey(..., 'owner')`, `PhoneKeyRevoked`, `closePhoneStreams([id])`.
- `revokePhoneKeysOf(db, userId, {orgId?, passkeyId?, passkeyKind?}, reason, at)` runs inside the caller's transaction
  (no event, like `revokeWatchKeysOf`) and returns the ids; the caller does not need to close streams: the stream's
  `PHONE_STREAM_RECHECK_MS` check ends them within 5 s, and `revokePhoneKeysOf` also calls `closePhoneStreams` for the
  ids (a rollback only costs the app a reconnect).
- Sweep (`sweepPhoneKeys`, from the desk-action sweep next to `sweepWatchKeys`): revoke `expired` keys past idle or age,
  end open pairings past `expires_at`, delete challenges older than a day and pairings older than 30 days.
- Logs: never the key, the code, the `Authorization` header or the request body of `pair`. No route puts a key or a
  code in a URL (the request log shows URLs through `redactUrl` in `app.ts`); the builder checks that no phone code
  path logs a header or a body, and a test greps the captured log lines for the key and the code.

### 5.8 Web (Settings and chat)

Settings > Phones and watches (`/settings/devices`) gets a panel "Guildwise app" below the watch panel:

- The list from `GET /api/devices/phone-keys`: label, organization, "Last used …" (or "Not used yet"), "Ends …", and
  Remove (ConfirmDialog, no passkey). Remove updates the list (invalidate the query).
- "Connect a phone" opens a sheet: a Confirm button runs the passkey prompt (`options` + `startAuthentication` +
  `POST pairings`). Only after that does the sheet draw `QrCode` (`components/security/QrCode.tsx`) with `qr`, plus
  the base address and the code as text for manual entry, and a countdown to `expiresAt`. It polls the pairing state
  every 2 s; `paired` shows "Connected: <label>" and refreshes the list; `expired` offers "Make a new code". Closing
  the sheet cancels an open code and drops it from memory.
- No passkey on this device: the same advice the watch panel shows ("add your phone or an approval passkey first").
- Chat: `UserBubble` shows "From your phone" for `data.via === 'phone'`.

### 5.9 docs/API.md

A new section "Phone app (`/api/phone/v1`)" after "Watch answers": what the key is (`gwm_`, one person, one
organization, hash only, idle and absolute end), pairing (Settings, passkey, QR format, base address with a path and
`AOM_PUBLIC_ORIGIN` holding that path, the exchange and its single error), authentication and key errors, every route
of 5.3 with its answer, sealed items, the chat-only rule ("Ada answers a phone message in words and takes no action on
it"), the cursor and stream contract of 5.6 (start-up order, `Last-Event-ID`, heartbeat, 410 resync, stream end on
removal), rate limits and the 405 `read_only` rule, and the Settings routes. `/api/v1` text stays as it is.

## 6. Threats and mitigations

| Threat | Mitigation |
| --- | --- |
| Lost or stolen phone | Remove from any signed-in device without a passkey: next request 401, stream closed within seconds. The key reads only; it cannot answer, approve, deploy or make Ada act (chat-only turns). Sealed items never show secrets or passkey items. Idle end after 30 days, absolute end after 90. Changing the password or recovering the account revokes every phone key (`revokeUserPasskeys`). The app should keep the key in the platform keystore (iOS Keychain, Android Keystore); noted for APP-3. |
| Stolen or photographed QR code | A code is made only after a fresh passkey check with user verification; lives 5 minutes; single use (atomic `UPDATE … RETURNING`); a newer code ends it; cancelling or closing the sheet ends it; only its hash is stored. The person's devices get a push naming the new phone, and the Settings list shows it with its first use, so a stolen pairing is visible and removable. The page hides the code when the sheet closes. |
| Guessing codes or keys | 32 random bytes each; the exchange is limited per address (`PHONE_PAIR_ATTEMPTS`); dead keys block the address after 5 tries (429 `too_many`); one error for every exchange failure, so a probe learns nothing. |
| A person in two organizations | One key per person **and** organization; every query filters on the key's `org_id` and the person's current rights there. Another organization's items and chats are 404. `/me` shows only the id and name of other organizations. Offboarding from one organization revokes only that organization's phone keys. |
| Removed member or person | Offboarding and `revokeUserPasskeys` (deactivation, leaving the last organization, resets) revoke the keys in the same transaction; authentication re-checks the person's status and membership on every request and revokes (`offboarded`) if either is gone; open streams end within `PHONE_STREAM_RECHECK_MS`. Removing the passkey that made a key revokes it. |
| Another person's data | The key binds to one person; no route takes a person or thread id; Desk reads use `DESK_VISIBLE` with the key's person; the Ada thread is only the Owner's standing thread created by that person; the org-key Ada thread is never matched. |
| Too many requests | 120 requests a minute per key (429 `rate_limited`, `Retry-After`), 30 Ada messages an hour per key, 2 streams per key, 1 h stream life, 10 codes an hour per person, 10 exchange attempts per 10 minutes per address, 5 dead keys per address. |
| Replay and duplicates | `clientMsgId` makes a resent chat message a no-op; the change cursor is monotonic. |
| Cross-site use of the key | Bearer header only, cookies never read, no CORS headers, so a browser page cannot use a key it does not hold; the origin exemption is safe for the same reason as `/api/v1/` and `/api/watch/v1/`. |
| Secrets in logs or storage | Only hashes stored; events carry ids and labels only; tests assert the key and code are in no table row and no event. |

## 7. What a second device (watch app, car) would reuse

- The key record and its code: `phone_keys` with a new `device_kind`, issuance after a passkey proof
  (`auth/passkey-proof.ts`), hashing, `authenticatePhoneKey` (parameterised by kind and prefix), revocation reasons and
  every revocation hook (one `revokePhoneKeysOf` call already covers all kinds), the sweep.
- The pairing-code exchange: `phone_pairings` plus `POST …/pair` with the kind in the code's row (a code made for a car
  yields a car key), the QR payload format (`v=1`, `base`, `code`).
- The change feed (`phoneChanges` is a function of person, organization and cursor) and the SSE loop with its
  registry, heartbeat and recheck.
- The sealed-item DTO and the chat-only turn source (`source: 'car'` would add one enum value).
- What a second device adds: its prefix, its route namespace with a version (`/api/car/v1`), its smaller DTOs, and its
  own limits. The watch Shortcut key stays as it is: it decides routine items, which this key never does.

## 8. How this relates to the watch key

Parallel tables and modules, one shared piece. The watch key decides Desk items, lives 30 days with a passkey renew
and is one per organization; the phone key only reads and chats, lives until idle or 90 days, and allows several
phones. Sharing `device_keys` would change the watch list, reminders and authentication (no kind filter) and the watch
tables, which the card forbids. The shared part is the passkey proof, moved unchanged and proven by the existing
`watch-keys.test.ts`.

## 9. Risks

- **Relay change** (`sendCeo` returning a result, the `source` origin): the browser path must stay byte-for-byte the
  same. Existing chat and CEO chat tests must pass unchanged; add a test that a web send still carries
  `source: 'web_session'`.
- **Gateway chat-only**: a missed write path would let a phone message act. Test a write op (`act`, `recommend`,
  `owner_word`, `desk_chat decide`) in a phone turn: refused.
- **Feed completeness**: a new projector that closes items without an `attention_trail` entry would be missed; the
  guard test in 5.6 catches it. The one-off backfill (`desk-attention-release` data migration, `eventSeq: null`) is
  not in the feed; the app's full reload on start covers it.
- **Base path**: the QR uses `AOM_PUBLIC_ORIGIN`; a server served under a path must have the path in that setting.
  Documented in docs/API.md.
- **Stream load**: one 1 s pump query per open stream (as `/api/v1/events/stream`); capped by 2 streams per key.
- **Ada owner-only**: non-Owner members get no chat on the phone (403 `ada_owner_only`); this follows the product
  rule, not a phone limit.

## 10. Acceptance criteria → design → tests

New server test files: `apps/server/test/phone-keys.test.ts` (pairing, storage, lifecycle, revocation, limits),
`apps/server/test/phone-api.test.ts` (routes, isolation, redaction, read-only, chat), `apps/server/test/phone-changes.test.ts`
(feed and stream, fake timers). Web: `apps/web/src/test/phone-keys-settings.test.tsx` and a `MessageList` marker test.

| Criterion | Design | Test |
| --- | --- | --- |
| Design document approved before build | This document | Design gate |
| QR after passkey, base with path, no code without passkey | 5.3 pairings, 5.8 | phone-keys: options+pairings with `SoftAuthenticator`; pairings without/with a bad assertion → 400 and no row; `phonePairingPayload('https://host/guildwise', code)` round-trips through `parsePhonePairingPayload`; app test with `AOM_PUBLIC_ORIGIN` holding a path returns that base. Web: the QR is not drawn before the passkey step. |
| Code exchanged once, in its lifetime; reused/expired/unknown refused alike | 5.3 pair | phone-keys: second exchange, expired (clock +5 min), unknown, cancelled, replaced code → identical 401 body; two concurrent exchanges → one 201. |
| Own prefix; only hash stored; key only in the exchange answer | 4, 5.1 | phone-keys: prefix `gwm_` ≠ `gww_`/`gwo_`/`gwk_`; no row of `phone_keys`, `phone_pairings` or `events` contains the key or the code; `gwm_` on `/api/v1` and `/api/watch/v1` → 401; `gww_`/`gwo_` on `/api/phone/v1` → 401. |
| Settings list with name and last use; remove → 401 and stream closed | 5.3, 5.7, 5.8 | phone-keys: list shape; DELETE → next request 401 `key_revoked`; open stream ends within `PHONE_STREAM_RECHECK_MS` (and at once in-process). Web: list, remove updates the list. |
| Idle expiry; person or membership removal revokes | 5.7 | phone-keys: clock + `PHONE_KEY_IDLE_MS` → 401 `key_expired`; max age; offboarding (`runOffboardingIn`, as `org-offboarding.test.ts` drives it) revokes that org only; `revokeUserPasskeys` revokes all; removing the issuing sign-in / approval passkey revokes; deactivated person → 401; sweep revokes `expired`. |
| who-am-I, Desk list, one item, Ada read, send, changes | 5.3 | phone-api: each route 200 with the documented shape (schemas parse the answers). |
| Other person's items and chats, org-key chat, other organization never returned | 5.3, 5.6, 6 | phone-api: A's key cannot get B's project item (404) nor an item of org Y with the person in both orgs (404, same body as unknown id); the Owner's key never returns the org-key thread's messages; a member's key → 403 `ada_owner_only`; the feed never emits B's or Y's items. |
| Every other write refused; phone message stored and shown from phone | 5.3 (405), 5.5 | phone-api: POST/PUT/PATCH/DELETE on a list of paths (answer, resolve, dismiss, deploy-like) → 405 `read_only`, nothing changed; sent message has `data.via = 'phone'`, `threadMessages` DTO exposes it, turn `source = 'phone'`; gateway refuses a write op in that turn; owner-word refused. Web: "From your phone" marker. |
| Passkey items and secrets only as a safe summary | 5.4 | phone-api: a `secret_access` approval, a passkey-level item and an org-level item → `sealed: true`, no body/options/data, also in the feed. |
| Feed: new, finished, Ada answer; resume without gaps or duplicates; heartbeat ≤ 60 s | 5.6 | phone-changes: create, resolve, agent reply → three changes in order; `CardCancelled` closes a question → `desk.item_closed`; read half, resume from `nextCursor` → the rest, no repeat; stream disconnect and reconnect with `Last-Event-ID` → no gap or repeat; fake timers: `: hb` within 60 s; `PHONE_STREAM_HEARTBEAT_MS <= 60_000`; guard test over projectors. |
| 429 per key and for pairing exchange | 4, 5.3 | phone-keys: 121st request in a minute → 429; 11th exchange attempt from an address → 429; 31st Ada message in an hour → 429; third stream → 429. |
| `/api/v1` and watch routes unchanged, tests pass | 3.2, 5.2 | Unchanged: watch-keys, watch-answers, watch-design-delivery, watch-design-approval, desk-direct-answers, public-api-* (including public-api-openapi: phone routes are outside `/api/v1`), org-offboarding, device-pairing, passkeys. |
| docs/API.md | 5.9 | Manual check of the doc against the routes; a test that every `/api/phone/v1` route registered is named in docs/API.md (like the OpenAPI equality idea, a simple string check). |

Suites for the testers (not unit): end-to-end pairing with a stand-in client against the documented examples.

## 11. Recommendation

Build option B as designed: a parallel `gwm_` phone key with its own tables and module, the passkey proof moved to a
shared function, a read-only `/api/phone/v1` with a person-scoped `seq` change feed, chat-only Ada turns marked
`source: 'phone'`, sealed items for passkey and security matters, and the revocation hooks next to every watch-key
hook. It meets every criterion without touching `/api/v1` or the watch tables.

Follow-ups outside this card: a self-unpair route for the app (a write, so not in V1), push notifications, and the
web Desk order on `/api/v1/desk` asked in the APP-3 ledger decision (it would change `/api/v1`, so it needs its own
card).
