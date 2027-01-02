# Outgoing events (webhooks, replay and stream)

Base: `/api/v1`, key scope `events:subscribe`. A subscription belongs to an API key and receives only what that key's
operator may see, in the event families the key can read (`board:read` card, `desk:read` desk, `ci:read` ci,
`deploy:read` deploy, `ada:read` ada).

## Envelope

```json
{ "id": "evt_103", "seq": 103, "type": "card.moved", "apiVersion": "v1", "occurredAt": "2026-01-15T10:00:00.000Z",
  "orgId": "...", "projectId": "...", "subject": { "kind": "card", "id": "...", "ref": "GWP-12" },
  "actor": { "kind": "person", "name": "Sam" },
  "data": { "fromStage": "build", "toStage": "review", "status": "queued" } }
```

Types: `card.created`, `card.updated`, `card.moved`, `card.done`, `card.cancelled`, `desk.item_opened`,
`desk.item_closed`, `ci.run_started`, `ci.run_finished`, `deploy.requested`, `deploy.started`, `deploy.finished`,
`ada.decision`, `ada.report_posted`, `ping`. One documented example per type is in `PUBLIC_EVENT_EXAMPLES`
(`packages/shared/src/public-api/events.ts`). Payloads carry ids and summary fields only.

## Headers and signature

Each delivery is a `POST` with `x-guildwise-event`, `x-guildwise-event-id` (same on every try),
`x-guildwise-delivery`, `x-guildwise-timestamp` (unix seconds) and `x-guildwise-signature`:
`sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` with the signing secret. During a secret rotation (24 h) the
header holds two comma separated signatures; accept either. Reject timestamps more than 5 minutes old.

```js
const ok = (secret, header, ts, body) =>
  header.split(',').some((s) => s.trim() === `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`);
```

## Delivery

At least once: deduplicate by event id. Order is not guaranteed; order by `seq`. Timeout 10 s. A network error,
timeout, 408, 429 or 5xx is retried (8 tries; waits of 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h, each +-10 %;
`Retry-After` honoured up to 1 h). Other 4xx are not retried. 410 switches the subscription off.

A subscription that keeps failing is switched off (status `disabled`, `disabledReason: "failing"`) and the key's
creator gets one Desk notice, when **50 deliveries in a row have failed**, or when it has had **no successful delivery
for 72 hours since its first failed try**. The 72-hour rule is checked on every try and also every 5 minutes by the
server, so it applies to a quiet subscription that gets few events too. The periodic check switches a subscription off
only when at least one delivery has used up its tries (or was refused for good) and no delivery is still waiting for a
retry. One delivery's 8 tries span about 45 hours, so a quiet subscription is switched off 72 hours after its first
failure at the earliest.
Redirects are not followed; the host must be public and the URL https.

## Endpoints

`GET /events?after=&types=&projectId=&limit=` (replay, default 100, max 500; 410 `replay_window_passed` beyond 7 days),
`GET /events/stream` (SSE, resume with `Last-Event-ID`, 2 per key, 1 h), `GET|POST /webhooks`,
`GET|PATCH|DELETE /webhooks/{id}`, `POST /webhooks/{id}/rotate-secret`, `POST /webhooks/{id}/ping`,
`GET /webhooks/{id}/deliveries?type=&status=&from=&to=&cursor=&limit=` (a cursor works only with the filters it was
made for),
`POST /webhooks/{id}/deliveries/{deliveryId}/redeliver`. The secret is returned once, on create and rotate.
The delivery log is kept 7 days.

The 7-day boundary that replay, the stream and a webhook resume check against is refreshed at most once a minute per
server (each server holds its own copy). A boundary up to a minute old lets a cursor just below the window through, so
the events are still replayed; it never refuses a cursor that is inside the window. A transaction that stays open
longer than 10 minutes is not covered by this guarantee.

## Writes need an Idempotency-Key

`POST`, `PATCH` and `DELETE` on `/webhooks` (create, update, delete, rotate-secret, ping, redeliver) go through the
`/api/v1` write guard: send an `Idempotency-Key` header (a unique string per intended change). Repeating a request
with the same key returns the first result instead of acting twice; a request without the header is refused. Reads
(`GET`, including replay and the stream) need no key.

**Except create and rotate-secret.** Their answer carries a secret, which is never stored, so a repeated
`POST /webhooks` or `POST /webhooks/{id}/rotate-secret` runs again even with the same `Idempotency-Key` and does not
return the first result: a retried create makes a second subscription, a retried rotate a new secret (the earlier one
keeps working for its 24-hour overlap). After a timeout, list the webhooks before you retry a create.
