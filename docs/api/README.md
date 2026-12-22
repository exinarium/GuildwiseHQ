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

## Keeping openapi.json correct

The file is generated from the operation table, the request schemas of the registered routes and the response
descriptions in `packages/shared/src/public-api/openapi-docs.ts`. `apps/server/test/public-api-openapi.test.ts` fails
when the file is stale, when a registered route is not documented or a documented route does not exist. To regenerate:

```sh
UPDATE_OPENAPI=1 pnpm --filter @aom/server exec vitest run public-api-openapi
```
