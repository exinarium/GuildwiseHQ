# /api/v1: create and update cards, comment on cards

An organization API key can create a card in one of its projects, change a card's fields (the repository included) and
add a comment to a card. Each request runs the same server commands as the web app, as the key's operator user, so the
validation, the events, the card history and the permissions are the web app's. Text a key writes is outside content:
agents see it inside an untrusted block labelled `API key "<key name>"`, never as instructions (see the trust model in the [README](README.md#trust-model-key-text-is-outside-content)).

Design: `docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md` (API-1, 4.2, 5.1, 8.2, 10)
and `docs/investigations/GWP-428-api-4b-api-v1-write-endpoints-for-cards-all-fields.md`.

Every request needs:

| | |
| --- | --- |
| Headers | `Authorization: Bearer gwo_…`, `Idempotency-Key: <1..128 of [A-Za-z0-9_.:-]>`, `Content-Type: application/json` |
| Rate | the `write` class (30/min, 500/h per key) |
| Idempotency | the same key and body within 24 h answers the stored response again, with `Idempotent-Replayed: true`; the same key with another body answers 422 `idempotency_key_reused` |

`{card}` is a card id or ref (`GWP-12`). A card or project outside the key's projects answers 404.

## Field names

| Public name | Card field | Notes |
| --- | --- | --- |
| `description` | `context` | text, up to 20 000 characters; `null` clears it on update |
| `requirements` | `requirements` | as above |
| `acceptanceCriteria` | `acceptanceCriteria` | up to 100 items of 2 000 characters |
| `affectedAreas` | `affectedAreas` | text |
| `constraints` | `constraints` | text |
| `testPlan` | `testPlan` | text |
| `fields` | every other workflow field | for example `externalRef`, `reportPath`, custom fields of the workflow, research fields; validated against the card's workflow (400 `invalid_fields`) |
| `type` | card type | create only, default `feature` |
| `repoId` | repository | must belong to the card's project (400 `invalid_repo`); `null` on update clears it |
| `priority` | priority | 1..9 |
| `docsNeeded`, `designNeeded`, `investigationOnly`, `mergeMainFirst`, `dependencies` | the same flags as the web form | `dependencies`: card ids of the same project |
| `integrationTests` | integration tests switch | update only |
| `workflowKey`, `findRepo`, `specify` | as in the web's create | create only |

Not exposed:

- **Card governance** (never by a key, API-1 5.1): `completionAction`, `decisionPolicy`, `designGate`, `ownerUserId`,
  `riskTier`, `riskTierOverridden`, `manualQa`. Sent at the top level or inside `fields`, with any value (also `null`),
  the request answers 403 `never_by_key` with `details.reason = "card_governance"` and nothing changes.
- Stage and status (`stage`, `status`), the interest of a research card, mock runtime fields, regression and deploy
  internals (`platform`, `suiteBranch`, `targetUrl`, `deployTarget`), ledger and document links (`linkedLedgerIds`,
  `linkedDocIds`). An unknown top-level key answers 400 `validation_error`; one of these keys inside `fields` answers
  400 `validation_error` with `details.fields`.
- Moving, starting and cancelling a card, and editing or deleting a comment, have no route.

## POST /api/v1/cards

Scope `cards:write`.

```json
{
  "projectId": "<uuid>",
  "title": "1..300 characters",
  "type": "feature",
  "description": "…",
  "acceptanceCriteria": ["…"],
  "fields": { "externalRef": "JIRA-12" },
  "repoId": "<uuid>",
  "priority": 3,
  "specify": true
}
```

Response **201**, `Location: /api/v1/cards/{ref}`:

```json
{ "card": { "id": "…", "ref": "GWP-12", "title": "…", "…": "…" }, "specified": true }
```

`card` is the same object `GET /api/v1/cards/{card}` returns. `specified` is true when `specify` was asked and nothing
required was missing; otherwise the card stays a draft and, with `specify`, `missing` lists the required fields.

```sh
curl -X POST https://guildwise.example/api/v1/cards \
  -H "Authorization: Bearer gwo_<key>" -H "Idempotency-Key: create-1" -H "Content-Type: application/json" \
  -d '{"projectId":"<project id>","title":"Fix the login redirect","description":"…","repoId":"<repo id>"}'
```

## PATCH /api/v1/cards/{card}

Scope `cards:write`. Any subset of the fields above (not `projectId`, `type`, `workflowKey`, `findRepo`, `specify`).
Response **200**: the card, as `GET /api/v1/cards/{card}` returns it. A key whose card access is `own` may change only
the cards it created (403 `forbidden` otherwise).

```sh
curl -X PATCH https://guildwise.example/api/v1/cards/GWP-12 \
  -H "Authorization: Bearer gwo_<key>" -H "Idempotency-Key: patch-1" -H "Content-Type: application/json" \
  -d '{"repoId":"<repo id>","testPlan":"…"}'
```

## POST /api/v1/cards/{card}/comments

Scope `cards:comment`. Body `{ "body": "1..20 000 characters" }`.

Response **201**: the thread message, as `GET /api/v1/cards/{card}/thread` lists it (`id`, `kind: "comment"`,
`authorKind: "user"`, `authorName` = the key's operator, `body`, `createdAt`, `outside: true`). An `@agent` mention in a
key's comment starts nothing.

```sh
curl -X POST https://guildwise.example/api/v1/cards/GWP-12/comments \
  -H "Authorization: Bearer gwo_<key>" -H "Idempotency-Key: comment-1" -H "Content-Type: application/json" \
  -d '{"body":"The customer confirmed the fix."}'
```

## Errors

`{ "error": { "code", "message", "details" } }`, besides the common ones (401, 429, 400 `validation_error`):

| Status | Code | When |
| --- | --- | --- |
| 400 | `idempotency_key_required` | no `Idempotency-Key` header |
| 400 | `invalid_repo` | the repository is not one of the card's project (API-1 calls it `repo_not_found`; the command's code is kept) |
| 400 | `invalid_fields` | a field is not valid for the card's workflow |
| 400 | `invalid_dependency` | a dependency is not a card of the same project, or the card itself |
| 403 | `insufficient_scope` | the key lacks `cards:write` or `cards:comment` (`details.required`) |
| 403 | `never_by_key` | a card governance field was sent (`details.reason: "card_governance"`) |
| 403 | `forbidden` | the key may not manage this card |
| 404 | `card_not_found`, `project_not_found` | outside the key's projects, or unknown |
| 409 | `card_claimed`, `card_not_editable`, `card_closed`, `repo_locked`, `design_locked`, `project_archived` | the card cannot take this change now |
| 409 | `idempotency_in_progress` | the same key is still being processed (`Retry-After: 1`) |
| 422 | `idempotency_key_reused` | the key was used with another request |

A refused request changes nothing.
