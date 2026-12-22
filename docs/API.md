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

The Blog writes and the key writes that predate this layer (`POST /api/v1/cards/{card}/comments`,
`POST /api/v1/projects/{projectId}/backlog`, `POST /api/v1/desk/{itemId}/answer|resolve|dismiss`) are on frozen
allow-lists; the key writes move onto the pipeline (and then need `Idempotency-Key`) in later changes.
