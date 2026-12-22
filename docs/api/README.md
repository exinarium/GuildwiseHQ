# The Guildwise HQ API

`/api/v1` lets your own tools do what you do in the app, through an organization API key with a fixed list of scopes. A
key acts as its own named operator, never as the owner, and actions on the never-list are refused for every key.

- Reference: [openapi.json](openapi.json), an OpenAPI 3.1 description of every endpoint with its scope, request and
  response shapes, errors and the event payloads.
- Guide with worked examples (a monitor, an operator script, the owner's devbox session):
  [User guide 4.34](../USER-GUIDE.md#434-the-api-scoped-keys-for-your-own-tools).
- Events: [events.md](events.md) (envelope, stream, replay, webhooks and the signature).
- Endpoint pages: [v1-cards-and-comments.md](v1-cards-and-comments.md), [v1-ada.md](v1-ada.md),
  [v1-regression-and-test-deploys.md](v1-regression-and-test-deploys.md).

## What `cardAccess` allows

`cardAccess` decides only which cards a key may **change**. A key reaches only the projects in its `projectIds`;
anything else is 404. With `all`, the key may change every card in those projects, whoever created it. With `own`
(the default), it may change only the cards its own operator created; another card is 403 `forbidden`. Reading
(board, cards, threads, handoffs, diffs) and commenting are the same for both values: every card of the key's
projects. `cardAccess` never adds a project, an organization-level item, a project setting or member management,
and it never lifts a scope or the never-list.

## Paging, rate limits and retries

- Lists page with an opaque `cursor` and a `limit` (default 50, at most 200); a cursor works only with the filters it
  was made for (else 400 `invalid_cursor`). The event feed is the exception: it pages by the sequence number `after`.
- Every answer after the key check carries `RateLimit-Limit` and `RateLimit-Remaining` (the window nearest its limit,
  this request counted), the same headers a 429 carries.
- Writes take an `Idempotency-Key`; webhook create and rotate-secret are not replayed (they run again), see
  [events.md](events.md#writes-need-an-idempotency-key).

## Keeping openapi.json correct

The file is generated only from the operation table (`PUBLIC_API_OPERATIONS`; there is no other route list), the
request schemas of the registered routes and the response
descriptions in `packages/shared/src/public-api/openapi-docs.ts`. `apps/server/test/public-api-openapi.test.ts` fails
when the file is stale, when a registered route is not documented or a documented route does not exist. To regenerate:

```sh
UPDATE_OPENAPI=1 pnpm --filter @aom/server exec vitest run public-api-openapi
```
