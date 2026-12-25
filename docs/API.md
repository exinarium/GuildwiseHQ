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
