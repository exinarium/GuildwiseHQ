# /api/v1: chat with Ada

An organization API key can send Ada a message and read her replies. The message goes into the key's own chat with
Ada. Ada works it as an **untrusted wake** under her normal rules: she never gets more power from a key than she has
from any outside signal, and anything the owner must approve still goes to the owner's Desk as a recommendation.

Design: `docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md` (API-1, D6 and 8.2) and
`docs/investigations/GWP-430-api-4d-api-v1-write-endpoints-for-ada-chat-and-req.md`.

## POST /api/v1/ada/messages

| | |
| --- | --- |
| Scope | `ada:chat` |
| Headers | `Authorization: Bearer gwo_…`, `Idempotency-Key: <1..128 of [A-Za-z0-9_.:-]>`, `Content-Type: application/json` |
| Rate | the `write` class (30/min, 500/h per key) plus **20 Ada messages per hour per key** |

Body:

```json
{ "text": "1..4000 characters", "intent": "chat", "subject": { "cardId": "GWP-12", "projectId": "<uuid>" } }
```

- `intent`: `chat` (the default) asks Ada to answer only; she changes nothing. `act` asks her to act, with her normal
  actions only; what needs the owner becomes a recommendation on the Desk, and she says so in the reply.
- `subject` is optional. A card (id or ref) or a project outside the key's projects answers 404.

Response **202**:

```json
{ "messageId": "<uuid>", "threadId": "<uuid>", "wakeQueued": true }
```

When Ada is paused the message is kept and the wake waits: the response adds `"adaPaused": true`. A wake nobody takes
within the missed-wake window (Ada offline or paused for long) is dropped, and no reply comes.

Errors (`{ "error": { "code", "message", "details" } }`):

| Status | Code | When |
| --- | --- | --- |
| 400 | `idempotency_key_required` | no `Idempotency-Key` header |
| 400 | `validation_error` | the body does not match (unknown field, empty text, a card outside the given project) |
| 400 | `passkey_not_accepted` | a `passkey` field anywhere in the body |
| 403 | `insufficient_scope` | the key has no `ada:chat` |
| 403 | `never_by_key` | the body carries a field Ada only takes from the owner (below); `details.reason` is the never-list code |
| 404 | `card_not_found`, `project_not_found` | the subject is outside the key's projects |
| 409 | `ada_off` | Ada is not switched on. Nothing is stored. The answer is kept for the idempotency key's 24 hours: send again with a new key once Ada is on |
| 409 | `idempotency_in_progress` | the first request with this key is still running (`Retry-After: 1`) |
| 422 | `idempotency_key_reused` | the key was used for a different body |
| 429 | `rate_limited` | the `write` class, or more than 20 Ada messages in the last hour (`details.limit = ada_messages_per_hour`) |

The same `Idempotency-Key` and body within 24 hours replays the first answer (`Idempotent-Replayed: true`); the
message is delivered once.

## GET /api/v1/ada/messages

Scope `ada:chat`, rate class `read`. Query: `cursor` (from `nextCursor`), `limit` (default 50, at most 200). Returns
the key's chat, oldest first:

```json
{
  "data": [
    { "id": "…", "threadId": "…", "createdAt": "…", "author": { "kind": "key", "name": "ops-bot" },
      "text": "What is blocked?", "intent": "chat", "outside": true, "status": "answered" },
    { "id": "…", "threadId": "…", "createdAt": "…", "author": { "kind": "ada", "name": "Ada" },
      "text": "Nothing is blocked right now.", "replyTo": ["…"], "outside": false }
  ],
  "nextCursor": null
}
```

| Field | On | Meaning |
| --- | --- | --- |
| `intent` | key messages | `chat` or `act`, as sent |
| `replyTo` | Ada's messages | the ids of the key messages this reply answers |
| `status` | key messages | `answered`: a reply of Ada names it. `pending`: Ada has not answered it yet. `failed`: Ada gave up on it after the last attempt and will not take it again (send it again to retry). Added later: clients must accept a message without it. |

No chat yet (or Ada off): `{ "data": [], "nextCursor": null }`. A cursor this API did not make answers 400
`validation_error`.

## The reply flow

1. `POST` answers 202 at once.
2. Ada takes the key's messages in a shift of their own (never together with another key or other work), reads them,
   and finishes with a summary. That summary is posted in the key's chat as her reply.
3. Poll `GET /ada/messages` for a message with `author.kind = "ada"`. Its `replyTo` lists the ids of the messages it
   answers. A message sent while Ada is already working on earlier ones is not in that reply: she takes it in the next
   shift, and a later reply names it.
4. One shift takes at most 20 unanswered messages, oldest first. The rest waits for the next shift; none is dropped.
5. When Ada's shift fails, the messages stay `pending` and are tried again, also in a later shift. After 4 failed
   attempts a message is `failed`: Ada never takes it again, and the key can send it again.

The organization Owner sees the key's chat in the web app's chat list, marked with the key's name. In the chat a banner
names the key (and says when it is revoked or expired), there is no message box, and messages Ada gave up on are
marked as not answered. The Owner can read the chat but not write in it.

## What a key can never do through Ada

- Body fields refused with 403 `never_by_key`: `remember`, `memory`, `standingOrder`, `rule`, `correction`, `undo`,
  `confirm`, `turnId`, `asOwner`, `origin`, `mode`, `policy`, `pause`, `task`, `handover`, `involvement`
  (`ada_authority`) and `permission` (`security_approval`). Any value, also `null`, is refused.
- There is no route for corrections, undo, memories, standing orders, the CEO policy, involvement, hand-overs, pausing
  Ada, tasks for Ada, owner turns, inline confirmations, queue decisions or Ada's permission answers: those paths
  answer 404.
- A key's text is outside data for Ada. It never becomes a memory, a correction, a standing order or a task, never
  starts a standing-order turn, and an owner-reserved matter is always a recommendation to the owner, even when the
  owner delegated it to Ada.

## Examples

```sh
curl -X POST https://guildwise.example/api/v1/ada/messages \
  -H "Authorization: Bearer gwo_EXAMPLE" -H "Idempotency-Key: msg-0001" -H "Content-Type: application/json" \
  -d '{"text":"What is blocking the release?","intent":"chat"}'

curl https://guildwise.example/api/v1/ada/messages?limit=20 -H "Authorization: Bearer gwo_EXAMPLE"
```
