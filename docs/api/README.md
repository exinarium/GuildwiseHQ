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

## Trust model: key text is outside content

Text a key writes comes from outside the organization. It is never an instruction and never the owner's words. Agents
see it inside an untrusted block labelled `API key "<key name>"`, and it is marked when it is stored. This covers:

- Card titles and fields a key creates or changes.
- Comments a key adds to a card (shown as "API key comment").
- Backlog titles and descriptions, whether the key added the item or edited an item a person added. The mark is kept per
  field. It stays until a person replaces the text in the app (a typo fix, an added paragraph or a change to another
  field does not clear it; an edit by the CEO never does). When the item is sent to the BA, the card it becomes carries
  the mark, so the BA sees the text inside an untrusted block.
- Desk answers: the ledger entry, the card threads and the vault decision file, which reads "answer written through API
  key ...: outside content, not an owner decision" with the answer inside an untrusted block.
- A card that also came from an inbound e-mail carries both marks.

## The operator's name

A key's operator has one name in the API: `api-key:<key name>`. It is the value of `/me` `operator.name`, the key list
`operator`, the key audit `actor`, event and webhook `actor.name` (with `actor.kind: key`), backlog
`source.operatorName`, card thread `authorName` and deploy run `requestedBy` whenever the key's operator is meant.
Until this release the last four showed `<key name> (API key)`, the name the app still shows.

## Key create and revoke

Creating a key writes the key, its operator and its audit event in one transaction, or nothing. Revoking writes the
revocation, its audit event and switches off the key's webhooks in one transaction; once the revoke answers, the key
is refused on its next request.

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

## Request size

A request body to `/api/v1` may be at most **2 MiB** on a self-hosted Guildwise HQ, and at most **1 MiB** on
Guildwise Cloud.

- The app answers a larger body with 413 and the usual JSON error (`{"error": {"code": "bad_request", ...}}`).
- On Guildwise Cloud the cloud edge refuses a body over 1 MiB before it reaches the app. Its answer is a plain HTTP 413
  page (HTML), not the JSON error.

Handle a 413 by its status code and do not expect a JSON body with it.

## Keeping openapi.json correct

The file is generated only from the operation table (`PUBLIC_API_OPERATIONS`; there is no other route list), the
request schemas of the registered routes and the response
descriptions in `packages/shared/src/public-api/openapi-docs.ts`. `apps/server/test/public-api-openapi.test.ts` fails
when the file is stale, when a registered route is not documented or a documented route does not exist. To regenerate:

```sh
UPDATE_OPENAPI=1 pnpm --filter @aom/server exec vitest run public-api-openapi
```
