# Public API (`/api/v1`)

The design is `docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md` (API-1). The full
guide follows with the OpenAPI file; this page describes how every write behaves. The Blog agent API
(`/api/v1/blog`, `gwk_` keys) is separate and documented in `docs/BLOG-API.md`; nothing here changes it.

## Writes: idempotency keys and the never-list

Every write (`POST`, `PUT`, `PATCH`, `DELETE`) with an organization key (`Authorization: Bearer gwo_...`) runs the
same steps, in this order. No header, query parameter, body field or key scope skips one.

1. **Key check**: key kind, revoked or expired, IP allow-list, organization active, the operation's scope
   (403 `insufficient_scope`), the write rate limits (429 `rate_limited`), then the audit row.
2. **Never-list** (below): refused with 403 `never_by_key`.
3. **Idempotency key** (below).
4. The command runs as the key's operator user, the same command the app uses, so permissions and side effects
   (events, Desk, notifications) are the same.

### Idempotency keys

- Header `Idempotency-Key`: 1 to 128 characters from `[A-Za-z0-9_.:-]`. **Required** on every write: without it the
  answer is 400 `idempotency_key_required`; a malformed value is 400 `validation_error` with
  `details.field = "Idempotency-Key"`.
- A key belongs to the API key that sent it: another API key using the same value gets its own result, never yours.
- **Same key, same request** (method, route, path parameters and JSON body; the order of object keys does not
  matter): the stored status and body are returned byte for byte with `Idempotent-Replayed: true`. Nothing runs
  again, and a replay does not count against the rate limits. It is audited with the code `idempotent_replay`.
- **Same key, different request**: 422 `idempotency_key_reused`. Nothing runs.
- **Same key while the first request still runs**: 409 `idempotency_in_progress` with `Retry-After: 1`.
- Kept **24 hours** after the first request; after that the key can be used again.
- Stored: 2xx and 4xx responses, except 401, 429 and 409 `idempotency_in_progress`. A 5xx frees the key, so a retry
  runs again (commands are transactional: a 5xx left nothing half done). Requests refused before the key is claimed
  (bad key, scope, rate limit, never-list, body validation) store nothing: a retry is checked again.
- Only a hash of the request and the response are stored, never the request body, headers or a secret. A response
  that would carry a secret is not stored.
- If the server stops after the command ran but before the response was sent, the key stays "in progress" until it
  expires. It is never taken over early (that could run the command twice): send the request again with a new key
  after checking whether the first one took effect.

### The never-list

What no key can ever do, whatever its scopes (API-1 section 5.1, kept word for word in
`packages/shared/src/public-api/never-list.ts`). A refusal is:

```json
{ "error": { "code": "never_by_key", "message": "Only the owner can do this, in Guildwise (...)",
  "details": { "reason": "<code>" } } }
```

and changes nothing: no command runs, no event is written and no idempotency key is stored. The request is still
audited (`org_api_log`, status 403, code `never_by_key`).

| `details.reason` | What |
| --- | --- |
| `owner_reserved` | Owner-reserved matters (completion action, manual QA, finalize, production deploy, ...) |
| `involvement_owner` | Decisions the owner keeps at their involvement level |
| `recipe_approval` | Delivery recipe, CI check and test-service approvals |
| `security_approval` | Grants, step-up and secret access approvals; keys, members, passkeys, 2FA, secrets |
| `passkey_level` | Desk items that need the owner's passkey. A `passkey` field anywhere in a body is 400 `passkey_not_accepted` |
| `plan_approval` | Plan approvals (design gate, owner approval, phase proposals, ...) |
| `ada_authority` | Teaching or steering Ada (corrections, undo, memories, standing orders, policy, involvement, pause) |
| `production` | Production deploys, releasing a queued run, rollback, publishing a release |
| `budget_extension` | More attempts or budget for a stuck card |
| `card_governance` | A card's completion action, decision policy, design gate, owner, risk tier or manual QA |

How the server enforces it: every write route is registered through `registerWrite`
(`apps/server/src/routes/public-api-write.ts`) from a row of `PUBLIC_API_OPERATIONS`, which names its scope and its
action. A route without an action, with an action on the never-list (`DENIED_ACTIONS`), or with target-dependent
never-list codes but no classifier cannot be registered, and any other `/api/v1` write fails start-up
(`apps/server/src/routes/public-api-guard.ts`). At request time the action, forbidden body fields, a `passkey` field
and the route's classifier (which reads the target from the server's own rows) are checked before the idempotency key
is claimed and before the command runs.

Only the Blog writes are on a frozen allow-list. Every key write, including the card comment write
(`POST /api/v1/cards/{card}/comments`) and the Desk and backlog writes below, is on the pipeline and needs
`Idempotency-Key`.

## Desk answers

A key closes a Desk item as its operator user, through the same commands as the web app, so the web app's rule for who
may answer applies unchanged (a "card access: own" key answers only items on its own cards, or any item under an "any
manager" decision policy). Every call needs an `Idempotency-Key`.

| Operation | Body | Success |
| --- | --- | --- |
| `POST /api/v1/desk/{itemId}/answer` | `{ answer, optionId? }` | 200 `{ item: DeskItem, ledgerEntryId, unblockedCardIds }` |
| `POST /api/v1/desk/{itemId}/resolve` | `{ resolution: approved\|rejected\|acknowledged, note? }` | 200 `DeskItem` |
| `POST /api/v1/desk/{itemId}/dismiss` | `{ note? }` | 200 `DeskItem` |

- Scope: `desk:answer:environment` closes environment items only; `desk:answer:all` closes any item that passes the
  never-list. An environment-only key on another item gets 403 `insufficient_scope` with
  `details.required = "desk:answer:all"`.
- Keys never decide approvals that need a passkey, and never anything on the never-list: such an item is refused with
  403 `never_by_key` and `details.reason` (`owner_reserved`, `involvement_owner`, `recipe_approval`,
  `security_approval`, `passkey_level`, `plan_approval`, `budget_extension`). The check reads the stored item before
  the idempotency key is claimed, and again inside the command's transaction. A key's decision is always recorded as
  made from a computer, whatever the request's device hint says.
- An item outside the key's projects, and an organization-level item without a project, is 404
  `desk_item_not_found`.
- The body is strict: `ledger`, `remember`, `editedBody`, `keepBlockedUntil` or `passkey` is a 400. A key's answer is
  always a ledger entry of scope `decision`.
- Errors of the command pass through unchanged, for example 403 `forbidden` (the operator may not answer this item),
  409 `already_answered`, 400 `wrong_kind`, `use_qa_actions`, `use_approval_actions`, `unknown_option`.
- What a key writes is marked as outside content: the ledger entry and the card thread answer carry
  `outside: { source: "api_key", keyId }`, and such a ledger entry never counts as evidence for Ada.

## Watch answers (`/api/watch/v1`)

The Apple Watch Shortcut (see `docs/watch/README.md`) uses its own routes with a per-device watch key:
`Authorization: Bearer gww_…`. A watch key is not an API key: it is refused on `/api/v1`, and these routes never read
cookies or API keys. Only the key's SHA-256 is stored. A key lives 30 days, or 14 days without use, and belongs to one
person in one organization.

| Operation | Body | Success |
| --- | --- | --- |
| `GET /api/watch/v1/next` | none | 200 `{ prompt: WatchPrompt \| null, allClear, text? }` |
| `POST /api/watch/v1/answer` | `{ promptId, choiceId }`, `{ promptId, words }` or `{ promptId, notNow: true }` | 200 `{ kind: done \| not_now \| ask_back \| refused, … }` |
| `POST /api/watch/v1/not-now` | `{ promptId }` | 200 `{ kind: not_now, text, more }` |
| `POST /api/watch/v1/undo` | `{ undoToken }` (in the body, never in the URL) | 200 `{ text, more }` |

- A prompt lives five minutes and is answered once; an identical retry gets the same read-back. A prompt whose item
  changed is refused `stale`.
- Only routine Desk items get choices. A passkey-level item has `level: "passkey"` and no choices; a Yes or No for it
  is refused with `reason: "passkey_level"` and counts toward the alarm.
- Refusals answer 200 `{ kind: "refused", reason, text }` with `reason` one of `passkey_level`, `wrist_nothing`,
  `stale`, `used`, `expired`, `rate_limited`, `not_allowed`, `already_answered`, `unclear`, `not_on_watch`.
- A refused key answers 401 `{ error: { code: revoked | key_expired | unknown_key }, text }`; too many unknown keys
  from one address answer 429. `text` is the sentence the Shortcut shows.
- 20 answers an hour and 60 a day per key. Going over, or five counted refusals in a row, revokes the key (the alarm)
  and notifies the person's devices.
- Keys are managed by the signed-in person under `/api/devices/watch-keys` (cookie session): `POST …/options`
  (a passkey challenge, `purpose: issue | renew`), `POST /api/devices/watch-keys` (issue, passkey; the secret is
  returned once), `GET …/{id}` (state), `POST …/{id}/renew` (passkey) and `DELETE …/{id}` (no passkey).

## Phone app (`/api/phone/v1`)

The Guildwise app on a person's phone reads that person's Desk and chats with Ada as them, in one organization.

- **The key.** `gwm_` + 32 random bytes, one per phone, person and organization (a person in two organizations pairs
  once for each). Only its sha256 is stored. It ends after 30 days without a request (`PHONE_KEY_IDLE_MS`), 90 days
  after it was made (`PHONE_KEY_MAX_AGE_MS`), when it is removed in Settings, when the person or their membership is
  removed, when their account is locked down or reset, or when the passkey that allowed it is removed. It is never
  accepted on `/api/v1` or `/api/watch/v1`, and no other key or cookie is accepted on `/api/phone/v1`.
- **Pairing.** In Settings > Phones and watches the signed-in person confirms with a passkey
  (`POST /api/devices/phone-keys/options`, then `POST /api/devices/phone-keys/pairings` with the assertion). The answer
  holds `base`, a one-time `code` (`gwmp_…`, 5 minutes, `PHONE_PAIRING_TTL_MS`) and `qr`:
  `guildwise://pair?v=1&base=<base, URL-encoded>&code=<code>`. `base` is `AOM_PUBLIC_ORIGIN` as configured and may hold
  a path (`https://host/guildwise`): a server behind a path prefix must have that path in `AOM_PUBLIC_ORIGIN`. The app
  builds every URL as `base + "/api/phone/v1/…"`. A newer code ends the person's open one; `GET …/pairings/{id}` answers
  `waiting`, `paired` (with the phone) or `expired`; `DELETE …/pairings/{id}` cancels it.
- **Exchange.** `POST /api/phone/v1/pair` (no key) `{ "code", "deviceName", "platform"? }` → 201
  `{ "key", "keyId", "person", "organization", "expiresAt", "idleDays", "apiPath" }`. This is the only answer that
  ever holds the key. A code works once; an unknown, used, expired, cancelled or replaced code, or a person who may no
  longer hold a key, all get the same 401 `pairing_refused`. 10 attempts per address in 10 minutes, then 429.
- **Authentication.** `Authorization: Bearer gwm_…` on every route below. 401 `unknown_key`, `key_revoked` or
  `key_expired` (with a sentence in `message`); 429 `too_many` after 5 dead keys from one address; 429 `rate_limited`
  over 120 requests a minute per key.
- **Routes.**
  - `GET /me`: the person, the key's organization (with the person's role), the id and name of their other
    organizations, the key, whether Ada is available (`reason: owner_only | ada_off` when not), `changesCursor` and
    the limits.
  - `GET /desk?cursor=&limit=` (1–100, default 50): the person's open items in this organization in the web Desk's
    order, with `urgency` (`waitingOnYou`, `pinned`, `blocking`, `affectedCards`), `nextCursor` and `counts`.
  - `GET /desk/{itemId}`: one item the person may see in the web Desk (open or closed, with `closedAt` and `outcome`).
    Another person's, another organization's or an unknown item: the same 404 `desk_item_not_found`.
  - `GET /ada/messages?before=&limit=` (1–100, default 30): the Owner's own standing chat with Ada, oldest first, with
    `olderCursor`. Only chat messages of the person and of Ada; `fromPhone` marks a message sent from a phone. The
    organization key's Ada chat is never returned. Not the Owner: 403 `ada_owner_only`.
  - `POST /ada/messages` `{ "text", "clientMsgId" }` → 202 `{ "message", "queued" }`; the same `clientMsgId` again
    → 200 with the stored message, no second message. The message is stored and shown in the web chat as "From your
    phone". **Ada answers a phone message in words and takes no action on it.** Its turn always runs in the restricted mode, also on a computer with full power on, and
    never uses a turn the owner opened on that computer. 409 `ada_off`, 409 `ada_busy`
    (an answer is running), 409 `ada_unavailable`, 429 `rate_limited` over 30 messages an hour per key. The
    messages of these errors name the CEO by the name the organization gave it; the codes stay the same.
  - `GET /changes?after=<seq>&limit=` (1–200): the person's changes after the cursor:
    `desk.item_opened` (with `title` and `sealed`), `desk.item_closed`, `desk.item_updated`, `ada.answer`,
    `ada.message_sent`. Each has `id = "<seq>:<item or message id>"` and `seq`. `nextCursor` is the last seq read; it
    only moves forward. 410 `replay_window_passed` when the cursor is too old: reload and continue from `/me`'s
    `changesCursor`.
  - `GET /changes/stream?after=` (or `Last-Event-ID`): the same changes as server-sent events, `id:` = the seq. It opens with an
    `: open` comment, then a `: hb` heartbeat every 25 s (`PHONE_STREAM_HEARTBEAT_MS`, never more than 60 s). The stream ends when the key is
    removed (at once on this server, otherwise within 5 s), expires, the person is removed, or after an hour. At most
    2 streams per key (429 `too_many_streams`).
- **Start-up.** `GET /me` (keep `changesCursor`), `GET /desk`, `GET /ada/messages`, then stream from `changesCursor`. A
  change between the reads arrives again at worst; resuming from the last seq seen misses nothing and repeats nothing.
- **Sealed items.** An item that needs a passkey, touches a secret or an access grant, cannot be read, or belongs to the
  organization rather than a project leaves with its title only: `sealed: true`, no `body` and no `options`, and
  `openInGuildwise.text` says to open it in Guildwise.
- **Read-only.** Any other `POST`, `PUT`, `PATCH` or `DELETE` under `/api/phone/v1` is 405 `read_only`. The phone
  cannot answer, approve, dismiss or deploy anything.
- **Settings.** `GET /api/devices/phone-keys` lists the person's phones (label, organization, `createdAt`,
  `lastUsedAt`, `expiresAt`, `state`); `DELETE /api/devices/phone-keys/{id}` removes one (no passkey, so a lost phone
  can be removed from any signed-in device).

## Backlog changes

| Operation | Body | Success |
| --- | --- | --- |
| `POST /api/v1/projects/{projectId}/backlog` | `{ title, description?, priority?, tags? }` | 201 `BacklogItem`, `Location: /api/v1/backlog/{id}` |
| `PATCH /api/v1/backlog/{itemId}` | `{ title?, description?, priority?, tags?, flagged? }` | 200 `BacklogItem` |
| `POST /api/v1/backlog/{itemId}/drop` | `{ reason? }` | 200 `BacklogItem` |

- Scope: `backlog:write`. Every call needs an `Idempotency-Key`.
- Reorder is `PATCH` with `{ priority }`: the Backlog sorts by priority, then newest first. There is no manual order.
- Remove is drop: the item stays in the history with status `dropped`. There is no hard delete.
- The item shows in the web Backlog as added by `<key name> (API key)`. The drop reason and the key are kept on the
  drop event as outside content.
- Errors: 404 `project_not_found` / `backlog_item_not_found` outside the key's projects, 409 `not_open` for an item
  that is done or dropped, 409 `project_archived`, 400 `validation_error` for unknown fields (`flagged` on add, `status`,
  `source`).
- No backlog action is on the never-list.
- Park/unpark and link/unlink are not available yet.

Clients of the earlier key routes on these paths: every call now needs `Idempotency-Key`, and resolve and dismiss
answer the `DeskItem` instead of `{ ok: true }`.
