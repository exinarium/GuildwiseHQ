# API-6: OpenAPI description, API guide and end-to-end test: design

Date: 2026-12-20, revised 2026-12-22 against the merged API (API-2, API-3, API-4a to 4e and API-5 are all on
`development` at `307fd9c6d`). This builds on the API-1 design
(`docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md`, merged in 35b5c64; cited as
"API-1 §n"). Every code name below was checked in this repository on 2026-12-22. A name marked **(new)** does not
exist yet.

This card adds **no endpoint, scope or never-list rule**. It documents the merged `/api/v1` and proves it end to end.
Where the merged code and API-1 differ, the merged code is documented and the difference is recorded on the card
(section 6).

**What the 2026-12-22 review changed** (section 8 has the per-assumption result):

- The operation table exists but does **not** list five key routes (the event replay and stream, and three webhook
  reads). The document still covers them, from a small doc-only list (A1, sections 4.2.4 and 6 D9).
- The public **response** types are TypeScript interfaces, not zod schemas. The doc map writes zod mirrors of them with
  a compile-time check against the interfaces (A3, section 4.2.4).
- Request, query and path shapes are taken from the **registered routes' own zod schemas**, collected with an `onRoute`
  hook, so they cannot drift (A2, A4, section 4.2.4).
- The key routes are registered by **three** plugins, not one (A4, section 4.2.5).
- The event schema is an envelope plus one strict data schema per type (`PUBLIC_EVENT_DATA`), not a union; the
  generator builds the `oneOf` (A5, section 4.2.3).
- `GET /me` names the operator `api-key:<name>`, while event actors and the thread show `<name> (API key)` (A6 holds for
  events; the e2e step 0 expectation is fixed; section 6 D8).

## 0. The question

How do we deliver, for the scoped-key API that API-2 to API-5 built:

1. one machine-readable OpenAPI 3.x document that validates and that a test keeps equal to the registered routes;
2. a user-guide chapter with three worked examples (monitor, operator script, the owner's devbox session);
3. one e2e spec that uses only a scoped key to file a card with a repository, answer an environment question, receive
   the events, and get refused for a never-list action, for a missing scope and after revocation?

## 1. The gate: is the API-1 design in the vault and architect-checked?

API-1 §14 is the architect's check; it is merged on development (35b5c64). It was not filed in the project vault. The
CEO decided on 2026-12-20 (card thread, Ada): treat the merged, architect-checked report as the API-1 design note; the
builder links that file and commit in the card thread as step 0 and does **not** stop on the missing vault copy. All
dependencies of this card have now merged.

## 2. Findings

### 2.1 What API-1 says about API-6

- **D8 / §13:** one operation table `PUBLIC_API_OPERATIONS` is the single source for route registration, scope, rate
  class, idempotency and the OpenAPI file; `docs/api/openapi.json` (OpenAPI 3.1) is built from the table and the zod
  schemas with `z.toJSONSchema`; a unit test fails when the file is stale or a registered route is not in the table.
- **§2:** all key routes are under `/api/v1/` with first segments `me, projects, cards, desk, backlog, ada, events,
  webhooks` (merged as `PUBLIC_API_SEGMENTS`). The blog's `/api/v1/blog/*` and `/api/v1/social/*` (`routes/blog-api.ts`,
  `gwk_` keys) are a different key kind and are **not** part of this document.
- **§3.4, §7.4:** `Authorization: Bearer gwo_…`; 401 `invalid_key|key_revoked|key_expired|…`; 403
  `insufficient_scope|never_by_key|ip_not_allowed|…`; 404 `*_not_found`; 400 `validation_error|idempotency_key_required|
  passkey_not_accepted|…`; 409 `idempotency_in_progress`; 422 `idempotency_key_reused`; 429 `rate_limited`.
- **§6:** signed webhooks, an SSE stream and a replay list, all from the event store's `seq`.
- **§13 (API-6 row):** guide with worked examples (webhook signature, cursor paging, idempotent retry, stream resume);
  E2E specs (tester's work).

### 2.2 What the merged code has (checked 2026-12-22)

**Shared, `packages/shared/src/public-api/`** (barrel `index.ts`, re-exported from `@aom/shared`):

- `operations.ts`: `PUBLIC_API_OPERATIONS: Record<id, PublicApiOperation>` with `{ id, method, path ('/api/v1/cards/{card}'),
  scope (ApiScope | null), rateClass, action?, never?: { forbiddenFields?, targetCodes?, where? } }`; 40 rows. Also
  `PUBLIC_API_SEGMENTS`, `PUBLIC_API_WRITE_METHODS`, `DESK_TARGET_CODES`, `DENIED_ACTIONS`, `toRouterPath`, `opOf`.
  **No request/response schemas, no success status, no summary.**
- **Not in the table** (they authenticate with a literal operation id in `routes/public-api-events.ts`):
  `GET /api/v1/events` (`events.list`), `GET /api/v1/events/stream` (`events.stream`), `GET /api/v1/webhooks`
  (`webhooks.list`), `GET /api/v1/webhooks/{id}` (`webhooks.get`), `GET /api/v1/webhooks/{id}/deliveries`
  (`webhooks.deliveries.list`); all scope `events:subscribe`, rate class `read`.
- Request zod schemas: `PublicCreateCardRequestSchema`, `PublicPatchCardRequestSchema`, `PublicCommentRequestSchema`
  (`cards.ts`); `ApiAnswerDeskItemRequest`, `ApiResolveDeskItemRequest`, `ApiDismissDeskItemRequest`,
  `ApiAddBacklogItemRequest`, `ApiEditBacklogItemRequest`, `ApiDropBacklogItemRequest` (`writes.ts`);
  `PostAdaMessageRequestSchema`, `AdaMessagesQuerySchema` (`ada.ts`); `PublicRegressionRunRequestSchema`,
  `PublicTestDeployRequestSchema` (`runs.ts`); `CreateWebhookRequestSchema`, `UpdateWebhookRequestSchema`,
  `DeliveryListQuerySchema` (`webhook-policy.ts`); `IdempotencyKeySchema` (`errors.ts`); `ApiScopeSchema`, `API_SCOPES`,
  `API_SCOPE_IMPLIES`, `effectiveScopes`, `API_SCOPE_LABEL`, `CreateOrgApiKeyRequestSchema` (`scopes.ts`).
- Response types are **TypeScript interfaces** (`read.ts`): `Page<T>`, `PublicProjectSummary`, `PublicProject`,
  `PublicCardSummary`, `PublicBoard`, `PublicCard`, `PublicCardThreadMessage`, `PublicHandoff`, `PublicDiff`,
  `PublicDeskItem` (with `keyMayAct`, `keyRefusal`), `PublicDeskHistoryEntry`, `PublicBacklogItem`, `PublicCiRun`,
  `PublicCiStatus`, `PublicEnvironment`, `PublicDeployRun`, `PublicDecision`, `PublicAdaReport`;
  `PublicCreateCardResponse<Card>` (`cards.ts`); `WebhookSubscriptionDto`, `WebhookAttemptDto`, `WebhookDeliveryDto`
  (`webhook-policy.ts`); `OrgApiKeyDto` (`scopes.ts`). No zod schema exists for any response.
- Events (`events.ts`): `PUBLIC_EVENT_TYPES` (15 types incl. `ping`), `PUBLIC_EVENT_FAMILIES` (family → read scope),
  `PublicActorSchema` (`kind: owner|person|agent|ada|key|system`), `PublicSubjectSchema`, `PublicEventSchema` (the
  **envelope**, `data: z.record(...)`), `PUBLIC_EVENT_DATA` (one `.strict()` zod schema per type) and
  `PUBLIC_EVENT_EXAMPLES` (one example per type). `docs/api/events.md` already documents the envelope, the webhook
  headers and the signature.
- Error codes of the write layer: `PUBLIC_API_ERROR` (`never_by_key`, `idempotency_key_required`,
  `idempotency_key_reused`, `idempotency_in_progress`, `passkey_not_accepted`); `never_by_key` carries
  `details.reason` = a `NeverByKeyCode` (`never-list.ts`).

**Server, `apps/server/src/routes/`:**

- `public-api.ts`: `orgApiKeyRoutes(ctx)` (session only: `GET /api/org/api-keys` admin, `POST /api/org/api-keys`
  owner + `requireStepUp`, 201 `{ key: OrgApiKeyDto, secret }`, `POST /api/org/api-keys/:id/revoke` admin,
  `GET /api/org/api-keys/:id/audit`), and `publicApiRoutes(ctx)` which registers `eventRoutes` (replay, stream, webhook
  reads and writes), the read plugins under `public-api/read-*.ts`, the Desk, backlog and card write plugins, and
  `GET /api/v1/me`.
- `public-api-ada.ts`: `publicApiAdaRoutes(ctx)` (`POST` and `GET /api/v1/ada/messages`); `public-api-runs.ts`:
  `publicApiRunRoutes(ctx)` (regression runs, test deploys). `app.ts:748-752` registers the four plugins;
  `guardApiV1Writes` (`public-api-guard.ts`) is an `onRoute` hook installed before them (`app.ts:587`).
- `registerWrite` (`public-api-write.ts`) reads the table row, checks it at registration and passes `opts.schema`
  (params/body zod) onto the route. Registration touches no database (ctx is only captured).
- Query schemas of the reads are server-local zod objects (`ListQuery`, `ProjectParams` in `read-projects.ts`,
  `DeskQuery` with `status: open|closed` default `open` in `read-desk.ts`, `FeedQuery` in `public-api-events.ts`).
- Existing route/table test: `apps/server/test/public-api-read.test.ts:63` asserts `hasRoute` for every table row.
  There is no check in the other direction (a route without a row), which is how the five event/webhook reads escaped.
- Event routes: replay returns `{ data, nextCursor }`, 410 `replay_window_passed` (7 days); stream answers
  `text/event-stream`, frames `id: <seq>\nevent: <type>\ndata: <envelope>`, heartbeat `: hb` every 25 s (which also
  closes the stream when the key is revoked or expired), resume via `after` or `Last-Event-ID`, 429
  `too_many_streams` above 2 per key, closes after 1 h.
- Actor in public events: `feed.ts:166` maps an operator user to `{ kind: 'key', name: display_name }`; the operator's
  display name is `"<key name> (API key)"` (`projections/api-keys.ts`). `GET /me` returns `operator.name =
  operatorName(name) = "api-key:<name>"` (`scopes.ts:98`), which the guide's 4.2 paragraph also uses.
- Desk: `keyMayCloseDeskItem` (`never.ts`) lets `desk:answer:environment` close the sub-kinds in
  `ENVIRONMENT_DESK_SUBKINDS` (`environment_problem`, `test_environment`, `run_stop_timeout`, `handoff_check_broken`);
  another item with an environment-only key is **403 `insufficient_scope`**, a never-list item is 403 `never_by_key`
  (e.g. `manual_qa` → `owner_reserved`). Answer body `{ answer, optionId? }`, response `{ item, ledgerEntryId,
  unblockedCardIds }`.
- Cards: `POST /api/v1/cards` takes `repoId`, `specify` and the writable fields, `.strict()`; 201 `{ card, specified,
  missing? }` with `Location`. `PATCH` with `completionAction` → 403 `never_by_key`, `details.reason: card_governance`
  (classifier `governanceInFields`).
- Backlog: `POST /api/v1/projects/{projectId}/backlog` (201), `PATCH /api/v1/backlog/{itemId}`,
  `POST /api/v1/backlog/{itemId}/drop`.
- CI and deploy reads: `GET /projects/{projectId}/ci`, `/ci/runs`, `/environments`, `/deploys`.

**Docs and guide:**

- `docs/api/` exists: `events.md`, `v1-ada.md`, `v1-cards-and-comments.md`, `v1-regression-and-test-deploys.md`. No
  README, no OpenAPI file.
- `docs/USER-GUIDE.md`: the org keys are described in one paragraph of **4.2 Members, invitations and guests**
  (line 822, "API keys. Organization, API keys ..."). 7.11 (line 2444) is the platform admin's blog keys page. The last
  section of chapter 4 is still **4.33**. 0 code fences in the guide.
- `docs/guide/assemble-guide.mjs`: unchanged since the design; no fenced code blocks, no link check.
- `packages/shared/src/release/user-guide.ts`: `parseGuide` does not know fences. `structural()` (used by
  `checkGuideUpdate`, which the runner's release-docs-prep runs over the whole guide) already checks `](#anchor)` links
  against heading slugs, scanning **every line**, fences included. `textErrors` refuses fences in text that a release
  update writes (not in hand-written text).
- E2E conventions: as before (`apiAs`, `inviteAndAccept`, `q`/`waitFor`, `stepUp`, accounts in `support/env.ts`).

## 3. Options and choices

### 3.1 How the OpenAPI document is produced

| Option | For | Against |
| --- | --- | --- |
| a) Hand-written YAML/JSON | No code | Drifts at once; ~45 operations by hand |
| b) `@fastify/swagger` from the live routes | Exactly the registered routes | New server runtime dependency; knows no scopes or never-list; response shapes are interfaces, so it would have none either |
| **c) Generated by a pure function from the table, the routes' own zod request schemas (collected by `onRoute`) and a doc map with response schemas, committed as `docs/api/openapi.json`, checked by a freshness test** | API-1 D8. Request shapes are the ones that validate requests; scopes and rate classes from the table; readable file without building | Generator (~250 lines) plus doc map (~45 entries and the response mirrors) |

**Choice: c.** OpenAPI **3.1.0** (zod's draft 2020-12 output is the 3.1 dialect).

### 3.2 Where the generator and the test live

`buildOpenApiDocument(input)` **(new)** is pure, in `packages/shared/src/public-api/openapi.ts`. Its input is the list
of collected routes `{ method, url, schema: { params?, querystring?, body? } }` (zod objects as registered). The test
in the server collects the routes and calls it: `apps/server/test/public-api-openapi.test.ts` **(new)**. With
`UPDATE_OPENAPI=1` the same test (re)writes the file; no `package.json` script is needed.

### 3.3 Validator

`@seriousme/openapi-schema-validator` as a devDependency of `@aom/server` (validates 3.0/3.1 against the official
schemas, resolves every `$ref`). Install with `aom devops install pnpm add @seriousme/openapi-schema-validator --dev`
in `apps/server`. If it cannot be installed, ask before falling back to a vendored OAS 3.1 schema with Ajv.

### 3.4 Where the guide chapter goes

**New section 4.34 "The API: scoped keys for your own tools"** in chapter 4 (Owners and Admins), plus one pointer
sentence in **4.2** (the existing org keys paragraph) and one in **7.11** (blog keys page). A sub-section of 7.11 would
put Owner material in the platform admin's chapter.

### 3.5 How the e2e spec gets an open environment question

Seed the Desk item with SQL on the key's own card (as `desk-level.spec.ts`); the answer goes through the real
`answerDeskItem` and the real event mapping. A real agent raise needs a runner and a new mock action.

### 3.6 How the e2e spec receives the events

The **stream** (`GET /api/v1/events/stream`) live, cross-checked with the **replay** (`GET /api/v1/events?after=`).
Webhooks need an https, publicly resolving URL the e2e stack cannot offer; the signature is covered by API-5's tests and
shown in the guide. Read the stream with Node's global `fetch` and a body reader (Playwright's request context buffers
bodies), with an `AbortController` and a 30 s timeout.

## 4. Design

### 4.1 Files

| File | Change | Who |
| --- | --- | --- |
| `packages/shared/src/public-api/openapi.ts` **(new)** | `buildOpenApiDocument(input: { routes: CollectedRoute[] }): OpenApiDocument` (pure), `OPENAPI_PATH = 'docs/api/openapi.json'`, `stableStringify(doc)`, `CollectedRoute` type | builder |
| `packages/shared/src/public-api/openapi-docs.ts` **(new)** | `PUBLIC_API_DOCS` (per operation: summary, description?, success status, response zod schema, extra error codes, `paged?`), `DOC_ONLY_OPERATIONS` (the five rows missing from the table), the response zod mirrors (`PublicCardSchema`, …) and their compile-time checks against the interfaces | builder |
| `packages/shared/src/public-api/index.ts` | export the two modules | builder |
| `docs/api/openapi.json` **(new, generated)** | the document | builder (generated) |
| `docs/api/README.md` **(new)** | index: `openapi.json`, guide 4.34, `events.md` and the three endpoint pages | builder |
| `apps/server/test/public-api-openapi.test.ts` **(new)** | validity, freshness, coverage both ways, errors, events, no secrets (4.2.5) | builder |
| `apps/server/package.json` + lockfile | devDependency `@seriousme/openapi-schema-validator`, through `aom devops install` | builder via DevOps |
| `docs/USER-GUIDE.md` | new **4.34**; one pointer line in **4.2** and in **7.11**; contents regenerated | builder |
| `docs/guide/assemble-guide.mjs` | fenced code blocks; link and anchor check (4.5) | builder |
| `docs/guide/guide-meta.mjs` + `guide-meta.test.mjs` | pure helpers `renderCodeBlock`, `checkGuideLinks` and tests | builder |
| `docs/guide/parts/head.html` | CSS for `pre.code` | builder |
| `packages/shared/src/release/user-guide.ts` | `parseGuide` and `structural()` skip fenced lines (+ cases in `packages/shared/test/user-guide.test.ts`) | builder |
| `e2e/tests/api-journey.spec.ts` **(new)** | the journey (4.6) | **tester** |
| `e2e/support/env.ts` (+ the account list the global setup seeds) | one new account `APIER` with an org of its own | **tester** |

No file under `apps/server/src`, `apps/web` or `apps/runner` changes; `operations.ts` is **not** edited (the five
missing rows are a follow-up for API-5's owner, section 6 D9). No existing spec changes.

### 4.2 The OpenAPI document

#### 4.2.1 Top level

```jsonc
{
  "openapi": "3.1.0",
  "info": { "title": "Guildwise HQ API", "version": "1", "description": "…scoped organization keys; see the user guide section 4.34…" },
  "servers": [{ "url": "https://{host}/api/v1", "variables": { "host": { "default": "guildwise.example.com" } } }],
  "security": [{ "orgApiKey": [] }],
  "tags": [ "me", "projects", "cards", "desk", "backlog", "ci", "deploys", "ada", "events", "webhooks" ],
  "paths": { … },
  "webhooks": { "event": { "post": { … the signed delivery … } } },
  "components": { "securitySchemes": { … }, "parameters": { … }, "headers": { … }, "responses": { … }, "schemas": { … } }
}
```

Paths are relative to the server URL (`/cards/{card}`); the coverage test compares `"/api/v1" + path`.

#### 4.2.2 Per operation

The operation list is `Object.values(PUBLIC_API_OPERATIONS)` plus `DOC_ONLY_OPERATIONS`, in that order.

- `operationId` = the table id (`cards.create`); `tags` from the first path segment (`ci.*` → ci, `deploy.*`/`deploys.*`
  → deploys).
- `security: [{ orgApiKey: ["cards:write"] }]` (3.1 allows role names for non-OAuth schemes), plus
  `x-guildwise-scope`, `x-guildwise-rate-class`, `x-guildwise-implied-by` (scopes whose `API_SCOPE_IMPLIES` contains
  it) and a description line "Needs scope `cards:write` (or a scope that implies it)". `me`: `security: [{ orgApiKey: [] }]`.
  Desk writes: note that `desk:answer:environment` covers environment items only and `desk:answer:all` the rest.
- Parameters: path params from the route's `schema.params` (or the path template when the route has none, as
  `string`), query params from `schema.querystring`, each property split into a `parameters` entry;
  `Idempotency-Key` (`components/parameters/IdempotencyKey`, `required: true`, pattern from `IdempotencyKeySchema`) on
  every write.
- `requestBody` (writes): from the route's `schema.body`, `$ref` `#/components/schemas/<Pascal(op.id)>Request`.
- Responses: the doc map's success status (200/201/202) with its response schema `$ref` and headers (`RateLimit-*`;
  writes `Idempotent-Replayed`; `Location` on 201 where the route sets it); every operation lists `400`, `401`, `403`,
  `404`, `422`, `429` (`$ref` to `components/responses`), writes add `409`; the `403` description names
  `insufficient_scope` and, when the row has `never`, `never_by_key` with its `forbiddenFields`/`targetCodes`. Event
  routes add `410 replay_window_passed`, and the stream `429 too_many_streams`.
- `GET /events/stream`: `text/event-stream`, `x-guildwise-event-schema: { $ref: "#/components/schemas/Event" }`, and
  the SSE framing in the description (`id: <seq>`, `event: <type>`, `data: <envelope>`, `: hb` every 25 s,
  `Last-Event-ID` or `after` to resume, 2 streams per key, closes after 1 h or when the key is revoked).
- `components.schemas.ErrorBody = { error: { code, message, details? } }`, one `examples` entry per common code.

#### 4.2.3 Auth and events

```jsonc
"securitySchemes": {
  "orgApiKey": { "type": "http", "scheme": "bearer", "bearerFormat": "gwo_…",
    "description": "An organization API key, created by the Owner under Organization, API keys. It acts as its own named operator, never as the owner. Scopes are fixed at creation. Never-list actions are refused for every key (403 never_by_key)." } }
```

- Events: register `PublicActorSchema`, `PublicSubjectSchema` and, per type `t` of `PUBLIC_EVENT_TYPES`, a component
  `Event.<t>` built as `PublicEventSchema.extend({ type: z.literal(t), data: PUBLIC_EVENT_DATA[t] })`. `Event` is
  `{ oneOf: [ $ref Event.<t> … ], discriminator: { propertyName: "type" } }` (written by the generator; zod has no
  discriminated union here). Each `Event.<t>` gets `examples: [PUBLIC_EVENT_EXAMPLES[t]]`. The document cannot invent
  fields because every data schema is API-5's own.
- `webhooks.event.post`: body `$ref: Event`; headers `x-guildwise-event`, `x-guildwise-event-id`,
  `x-guildwise-delivery`, `x-guildwise-timestamp`, `x-guildwise-signature` (`sha256=<hex HMAC-SHA256(secret,
  "<timestamp>.<raw body>")>`, two values during a 24 h rotation), as `docs/api/events.md`; responses 2xx delivered, 410
  disables the subscription, others retried (`PUBLIC_WEBHOOK_MAX_ATTEMPTS`).

#### 4.2.4 Schemas: where each shape comes from

| Shape | Source |
| --- | --- |
| Path, query, body of every route | the route's registered `schema.params` / `schema.querystring` / `schema.body` zod objects, collected by `onRoute` in the server test and passed to `buildOpenApiDocument` |
| Responses | `PUBLIC_API_DOCS[op].response`, zod mirrors written in `openapi-docs.ts` |
| Events | `PublicEventSchema`, `PUBLIC_EVENT_DATA` |
| Scope, rate class, never-list | table row (or `DOC_ONLY_OPERATIONS` row) |

**Response mirrors.** Write one zod schema per public DTO (`PublicProjectSummarySchema`, `PublicProjectSchema`,
`PublicCardSummarySchema`, `PublicBoardSchema`, `PublicCardSchema`, `PublicCardThreadMessageSchema`,
`PublicHandoffSchema`, `PublicDiffSchema`, `PublicDeskItemSchema`, `PublicDeskHistoryEntrySchema`,
`PublicBacklogItemSchema`, `PublicCiRunSchema`, `PublicCiStatusSchema`, `PublicEnvironmentSchema`,
`PublicDeployRunSchema`, `PublicDecisionSchema`, `PublicAdaReportSchema`, `WebhookSubscriptionDtoSchema`,
`WebhookDeliveryDtoSchema`, and the `/me` and write responses: `{ card, specified, missing? }`, `{ item,
ledgerEntryId, unblockedCardIds }`, the run and Ada message responses read from `commands/key-runs.ts` and
`ceo/key-chat.ts`), and a `pageOf(item)` helper for `{ data: T[], nextCursor: string | null }`. Under each, a
compile-time check that the mirror and the interface are assignable both ways, so a changed interface breaks
`pnpm typecheck`:

```ts
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const same = <T extends true>() => undefined as unknown as T;
same<Same<z.output<typeof PublicCardSchema>, PublicCard>>();
```

(`completionAction: unknown` → `z.unknown()`, `truncated?: true` → `z.literal(true).optional()`; if
`exactOptionalPropertyTypes` makes `Same` fail on optional keys, compare with `Required<>` on both sides and say so in
a comment.) For a write response that is an inline object in the server, the mirror is checked by a route test
snapshot instead (the existing `public-api-*.test.ts` already assert those bodies; cite the test in a comment). No API
code changes; if a response turns out to be untyped `any`, write the mirror from the route test and file
`aom backlog suggest` for a typed DTO.

**Generating with zod 4:**

```ts
const out = z.registry<{ id: string }>();
for (const [id, s] of Object.entries(NAMED_RESPONSE_SCHEMAS)) out.add(s, { id }); // DTOs first: $ref, not inlined
for (const op of ops) out.add(docs[op.id].response, { id: `${pascal(op.id)}Response` });
// events: Event.<type> components
const inp = z.registry<{ id: string }>();
for (const r of routesWithBody) inp.add(r.schema.body, { id: `${pascal(opIdOf(r))}Request` });
const toJs = (reg, io) => z.toJSONSchema(reg, { target: 'draft-2020-12', io, unrepresentable: 'any',
  uri: (id) => `#/components/schemas/${id}` }).schemas;
const schemas = { ...toJs(out, 'output'), ...toJs(inp, 'input') };
```

Drop `$schema`/`$id` from every component. Query and path objects are converted one by one with `io: 'input'` and
split into parameters. `stableStringify` sorts object keys except `paths` (operation order) and `properties` (schema
order) and ends with a newline. Any `{}` left for a public field (a transform, a date) is replaced in the mirror by an
explicit schema; dates are ISO strings.

**Doc-only operations.** `DOC_ONLY_OPERATIONS` holds `events.list`, `events.stream`, `webhooks.list`, `webhooks.get`,
`webhooks.deliveries.list` in the `PublicApiOperation` shape (`scope: 'events:subscribe'`, `rateClass: 'read'`), with a
comment that they belong in `PUBLIC_API_OPERATIONS` and are kept here only until they move. The test (step 4) fails
if one of them is also in the table, so the list shrinks when that is fixed.

#### 4.2.5 The test (`apps/server/test/public-api-openapi.test.ts`)

**Route collection.** A fresh `Fastify()` with `setValidatorCompiler(validatorCompiler)` and
`setSerializerCompiler(serializerCompiler)` (as `app.ts:449`), an `onRoute` hook pushing `{ method, url, schema }` for
every `url` starting with `/api/v1/`, then `register(publicApiRoutes(ctx))`, `register(publicApiAdaRoutes(ctx))`,
`register(publicApiRunRoutes(ctx))`, `await app.ready()`. `ctx` is the test world's (registration only captures it).
Drop `HEAD`, drop `/api/v1/blog` and `/api/v1/social`, normalise `:param` → `{param}`.

1. **Valid:** `new Validator().validate(doc)` is valid; on failure print the errors.
2. **Fresh:** `stableStringify(doc)` equals `docs/api/openapi.json` byte for byte; `UPDATE_OPENAPI=1` writes it
   instead (and still asserts validity). Message: "docs/api/openapi.json is stale: run UPDATE_OPENAPI=1 pnpm --filter
   @aom/server exec vitest run public-api-openapi".
3. **Routes → document:** every collected route is an operation of the document.
4. **Document → routes:** every operation is a collected route, and `hasRoute({ method, url })` is true on the full
   `createApp` world app (catches a fourth plugin that `app.ts` registers or one it forgets). Also: every table row and
   every `DOC_ONLY_OPERATIONS` row is in the document once; no doc-only id is also a table id.
5. **Nothing else under `/api/v1`:** a source scan of `apps/server/src/**/*.ts` for `'/api/v1/` or `` `/api/v1/``
   finds it only in `routes/blog-api.ts`, `routes/public-api*.ts`, `routes/public-api/**` (and comments). A route added
   in another file fails here even if it escaped the collector.
6. **Errors listed:** every operation has 400, 401, 403, 404, 422, 429; every write has 409 and the required
   `Idempotency-Key`; every operation except `me` names exactly one scope in `API_SCOPES`.
7. **Events:** `Event.oneOf` has one branch per `PUBLIC_EVENT_TYPES` entry, none extra; each example validates against
   its branch's data schema (`PUBLIC_EVENT_DATA[t].parse`).
8. **No secrets:** the serialised document matches no `gwo_[A-Za-z0-9_-]{20,}`, `whsec_[A-Za-z0-9_-]{20,}` or `gwk_`
   pattern except the placeholders (`gwo_EXAMPLE…`, `whsec_example_do_not_use`).

Keep `public-api-read.test.ts:63` as it is.

### 4.3 `docs/api/README.md`

What the API is (one paragraph); "Reference: [openapi.json](openapi.json)"; "Guide:
[User guide 4.34](../USER-GUIDE.md#434-the-api-scoped-keys-for-your-own-tools)"; links to `events.md`, `v1-ada.md`,
`v1-cards-and-comments.md`, `v1-regression-and-test-deploys.md`; how to regenerate the document. If one of those pages
disagrees with the merged code, fix the page and record the difference (section 6).

### 4.4 The guide: section 4.34

Heading `### 4.34 The API: scoped keys for your own tools` (anchor `#434-the-api-scoped-keys-for-your-own-tools`),
after 4.33 and before the unnumbered "Discovery" chapter. About 220 to 280 lines, the guide's style (short paragraphs,
**bold** UI names, the five callout labels only, `####` sub-headings).

1. **What it is.** `/api/v1` lets your tools do what you do in the app, through a named key that acts as its own
   operator, never as you. Its actions show as "`<name> (API key)`" on cards, the Desk and in events; the key list and
   `GET /me` call the operator `api-key:<name>` (say both, as merged; D8). Everything it sends is outside content.
   Links: `docs/api/openapi.json`, `docs/api/README.md`.
2. **Create a key.** Owner only, **Organization, API keys**, **New key** (name, scopes, projects, card access "own" or
   "all", expiry 90 days by default and at most 365, IP list), confirm it is you, copy once. Revoke (Owner or Admin),
   last used, **Audit**. Use the merged UI wording (4.2 paragraph and the web page).
3. **Scopes.** Table from `API_SCOPES` and `API_SCOPE_LABEL`, with what each implies (`API_SCOPE_IMPLIES`). Scopes never
   widen; make a new key.
4. **The never-list.** Plain-language table from `never-list.ts` (`NeverByKeyCode` values and their messages): what no
   key can ever do and why. Answer `403 never_by_key` with `details.reason`. **No workaround**: "do it yourself in
   Guildwise". Desk reads and `desk.item_opened` events carry `keyMayAct` (and reads `keyRefusal`), so a tool never
   guesses. Note: an environment-only key on a non-environment item gets `403 insufficient_scope`, not `never_by_key`.
5. **Sending requests.** Base URL, `Authorization: Bearer`, `Idempotency-Key` on every write (replay returns the stored
   response with `Idempotent-Replayed: true`; 422 `idempotency_key_reused` for a different body; 409 while the first
   runs), errors `{ error: { code, message, details } }` with a table of the common codes, cursor paging (`limit`,
   `cursor`, `nextCursor: null` at the end), rate limits (`GET /me` `limits`), 429 with `Retry-After`.
6. **Receiving events.** Envelope; families and their read scopes (`PUBLIC_EVENT_FAMILIES`); replay
   (`GET /events?after=`, 7 days, 410 when older); stream (`Last-Event-ID`, heartbeat, 2 per key); webhooks (create,
   secret shown once, https only, retries, switched off after failing); verifying the signature (the worked example of
   `docs/api/events.md` / API-1 §6.4 with made-up secret `whsec_example_do_not_use`).
7. **Example 1: a monitor** (`board:read`, `desk:read`, `ci:read`, `deploy:read`, `events:subscribe`). `GET /me`; a loop
   on `GET /events/stream?types=card.*,desk.*,ci.*,deploy.*` printing one line per event and alerting on
   `ci.run_finished` with `status: failed` and `deploy.finished` with `status: failed`; resume with `Last-Event-ID`. A
   write with this key → `403 insufficient_scope`.
8. **Example 2: an operator script** (`cards:write`, `desk:answer:environment`, `backlog:write`, `board:read`,
   `desk:read`, `backlog:read`). `POST /cards` with `projectId`, `title`, `description`, `repoId` → 201 `{ card: { …
   repoId }, specified }`; `GET /desk?status=open` → the environment item with `keyMayAct: true`; `POST
   /desk/{itemId}/answer` with `optionId` of "It is fixed: re-run" → 200 `{ item: { status: … }, ledgerEntryId,
   unblockedCardIds }`; `POST /projects/{projectId}/backlog` → 201; `POST /backlog/{itemId}/drop` → 200. Each with an
   `Idempotency-Key`.
9. **Example 3: the owner's devbox session.** One key for the week's relay work (`projects:read`, `cards:write`,
   `desk:answer:environment`, `backlog:write`, `ci:read`, `deploy:read`, `events:subscribe`, plus the reads it needs),
   7-day expiry, in an environment variable on the devbox. List projects and repositories (`GET /projects`), file a card
   with a repository, answer the environment question, drop a backlog item, follow CI and deploys (`GET
   /projects/{id}/ci`, `/ci/runs`, `/deploys`, the stream filtered to `ci.*,deploy.*`). Then a never-list action
   refused: `PATCH /cards/{card}` `{"completionAction":"merge"}` → `403 never_by_key`, `details.reason:
   "card_governance"`, card unchanged. End with revoking the key.
10. **Troubleshooting:** 401 codes, 403 `insufficient_scope` vs `never_by_key`, 404 for ids outside the key's projects,
    409, 429 (`too_many_streams` too).
11. `> **In the app:** Organization, API keys`.

**Example format.** A `text` block with `export GW=http://localhost:4600/api/v1` and
`export GW_KEY=gwo_EXAMPLE_replace_with_your_key`, then one fenced `sh` block per request and one fenced `json` block
"Response (201)" with placeholder ids, refs and times. Rules: placeholders only; **no line inside a code block starts
with `#`**; one request per block.

**Running the examples (AC6).** Run each example against a local server with the merged API and take the documented
responses from that run, ids, times and keys replaced by placeholders. Ask DevOps for a local server (`aom devops
"start the app locally with a database for running the API guide examples"`); if none is available in the build shift,
write the examples from the OpenAPI document and the route tests, say so in the handoff, and the **tester runs them
against the e2e server** in the Test stage (test plan 4). The handoff records which example ran where.

**Pointers:** in 4.2, at the end of the "API keys." paragraph: "How to use a key, with worked examples: 4.34." In
7.11, one sentence: "Keys for your organization's own tools (Organization, API keys) are in
[4.34](#434-the-api-scoped-keys-for-your-own-tools); the keys on this page are only for the blog agents."

### 4.5 Guide build changes

In `docs/guide/assemble-guide.mjs`, before the heading checks:

```js
if ((m = /^```(\w*)\s*$/.exec(l))) {            // fenced code block
  const body = [];
  i++;
  while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++]);
  if (i >= lines.length) fail(`unclosed code block that starts at line ${start + 1}`);
  i++;
  out.push(renderCodeBlock(m[1], body));          // <pre class="code" data-lang="sh"><code>…escaped…</code></pre>
  continue;
}
```

- `renderCodeBlock(lang, lines)` and `checkGuideLinks(md, docsDir)` in `guide-meta.mjs` (pure; tested in
  `guide-meta.test.mjs`: escaping of `<`, `&`, quotes; a `# ` line inside a fence is code, not a title; an unclosed
  fence fails; a broken `](#anchor)` and a missing `](file.md)` are reported; `http(s):`/`mailto:` skipped; links inside
  fences ignored).
- `checkGuideLinks` follows `structural()`'s anchor rule (slugs of `##`/`###`/`####` headings outside fences) and also
  checks relative file links from `docs/` (and `#fragment` on `USER-GUIDE.md`). The assembler prints every broken link
  and sets `process.exitCode = 1`.
- `parts/head.html`: `pre.code { font: 8.5pt/1.35 <the head's monospace font>, ui-monospace, monospace; background:
  #f6f7f9; border: 1px solid #e3e6ea; border-radius: 4px; padding: 6px 8px; white-space: pre-wrap; word-break:
  break-all; page-break-inside: avoid; }`.
- `packages/shared/src/release/user-guide.ts`: `parseGuide` never takes a fenced line as a heading, and `structural()`
  skips fenced lines in its link scan. One test case each. The contents block stays byte-identical to the assembler's.
  (The release update's `textErrors` still refuses fences in text **it** writes; leave that rule.)
- Run `node docs/guide/assemble-guide.mjs` (commit the regenerated contents) and `node docs/guide/build-guide.mjs` if
  Chromium runs; otherwise say so in the handoff and do not commit a PDF from a broken stack.

### 4.6 The e2e spec (tester): `e2e/tests/api-journey.spec.ts`

Serial, self-contained, its own account and org, no runner.

**Setup**
1. New account `APIER` (`apier@e2e.test`) in `support/env.ts`, `inviteAndAccept` in `beforeAll`, `api = apiAs(APIER)`.
2. Project `API` with two repositories (`paths.origin`, two names) via `/api/projects` and `/api/projects/:id/repos`.
   The card is filed on the **second** one.
3. Keys, as the Owner after `stepUp`: `POST /api/org/api-keys` `{ name, scopes, projectIds, cardAccess, expiresAt }`
   → 201 `{ key, secret }`:
   - `devbox`: `cards:write`, `desk:answer:environment`, `backlog:write`, `events:subscribe`, `board:read`,
     `desk:read`; project `API`; `cardAccess: 'all'`; expiry in 1 day;
   - `readonly`: `board:read`, `events:subscribe`; project `API`.
   Secrets in memory only, never in files or output.
4. `afterAll`: `POST /api/org/api-keys/:id/revoke` for any key still active; abort the stream.

**Steps with only the `devbox` key** (global `fetch`, no cookies):

| # | Step | Expect |
| --- | --- | --- |
| 0 | `GET /me` | 200; `key.name = 'devbox'`, `key.scopes` as created; `operator.name = 'api-key:devbox'` |
| 1 | Open `GET /events/stream?types=card.*,desk.*` and read frames into an array | 200, `content-type` starts with `text/event-stream` |
| a | `POST /cards` `{ projectId, title, description, repoId: <second>, specify: false }` + `Idempotency-Key: e2e-<run>-a` | 201; `card.repoId` = second repo; `Location` header; `GET /cards/{ref}` same `repoId`; as the Owner `GET /api/cards/:id` shows it. Replay same key/body → same body, `Idempotent-Replayed: true`, one card (SQL) |
| b | Seed an open environment question on that card (SQL, as `desk-level.spec.ts`): `kind 'question'`, `subkind 'environment_problem'`, `status 'open'`, card, project, org, title, `options` `[{ id: ENV_OPTION_FIXED, label: 'It is fixed: re-run' }]`, `routed_to 'manager'`, `blocking false`. Then `GET /desk?status=open` | the item listed with `keyMayAct: true`, `keyRefusal: null` |
| b | `POST /desk/{itemId}/answer` `{ answer: 'Fixed on the devbox', optionId: ENV_OPTION_FIXED }` + `Idempotency-Key` | 200; `item.status` closed/answered as merged; SQL row not open, answered by the operator user |
| c | Wait (≤ 20 s) for a `card.created` with `subject.id` = the card and a `desk.item_closed` with `data.itemId` = the item | envelope keys `id, seq, type, apiVersion: 'v1', occurredAt, orgId, projectId, subject, actor, data`; `actor = { kind: 'key', name: 'devbox (API key)' }`; `card.created.data` = `{ title, stage, status, repoId }` with the second repo; `desk.item_closed.data` = `{ itemId, resolution, by }`. Then `GET /events?after=<first seq - 1>&types=card.*,desk.*` lists both in `seq` order |
| c | Shape check | read `docs/api/openapi.json`; each received event's `data` keys equal the `properties` of `Event.<type>`'s data schema (small helper, no new dependency) |
| d | `PATCH /cards/{ref}` `{ completionAction: 'merge' }` + `Idempotency-Key` | 403 `never_by_key`, `details.reason = 'card_governance'`; `GET /cards/{ref}` `completionAction` unchanged; SQL: no new card update event |
| e | `readonly` key: `POST /cards` | 403 `insufficient_scope`, `details.required` names `cards:write`; SQL card count unchanged |
| f | Revoke `devbox` as the Owner, then `GET /me` | 401 `key_revoked`; the stream ends within 30 s |

Optional: a `manual_qa` item on the card answered with `devbox` → 403 `never_by_key`, `details.reason =
'owner_reserved'` (`keyMayCloseDeskItem` returns the never-list reason before the environment-scope check), row still
open. Use whatever the merged route answers and note it.

Unique names (`e2e-<run id>`) everywhere; no dependence on other specs.

### 4.7 Security points

- No real key, secret or token in the guide, the document, `docs/api/README.md` or fixtures; test step 8 and the
  repository's gitleaks config catch accidents.
- The guide never suggests a way around a never-list item.
- The spec creates and revokes its keys at test time and never prints a secret (send `Authorization` from Node `fetch`;
  no request traces for these calls).

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Build after the API-1 design is available and architect-checked; thread links the note | Section 1; step 0 |
| OpenAPI 3.x committed and valid | 3.1, 3.3, 4.2; test step 1 |
| Every endpoint with method, path, scope, schemas, 401/403/404/422; none missing, none extra; a test enforces it | 4.2.2, 4.2.4; test steps 3 to 6 |
| Auth scheme and event delivery with payload schemas | 4.2.3; test step 7 |
| Guide chapter next to/linked from 7.11, links the OpenAPI doc | 3.4, 4.4 (4.34 + pointers in 4.2 and 7.11) |
| Three worked examples, copy-pasteable, run against a local server | 4.4 items 7 to 9, "Running the examples" |
| Devbox example covers the relay work and a never-list refusal | 4.4 item 9 |
| E2E: scoped key files a card with a repo, answers an environment question, receives events | 4.6 steps 0, a, b, c |
| E2E: never-list 403 with nothing changed; missing scope refused | 4.6 steps d, e (and f) |
| Guide builds with no broken links or anchors | 4.5 |
| Every API-1 vs merged difference recorded in the thread | Section 6 |

## 6. Differences between API-1 and the merged API (record on the card)

The builder re-checks each and posts the final list with one `aom comment` (one line each: API-1 says, code does,
documents show). The documents follow the code.

| # | API-1 says | Merged code | Source |
| --- | --- | --- | --- |
| D1 | Validation is 400 `validation_error`; 422 is `idempotency_key_reused` only | Same in code; the card text's "422 validation" is a card-text difference. The document lists 400 for validation, 422 for the idempotency conflict | API-1 §7.4, card |
| D2 | Short create/patch card body; `repo_not_found` | Wider `.strict()` body (`fields`, flags, `dependencies`, `specify`, `findRepo`, `workflowKey`); repository errors from the command | `cards.ts`, `write-cards.ts` |
| D3 | Test deploy response `{ run }` | The merged `testDeployAsKey` shape (read it) | `public-api-runs.ts`, GWP-431 |
| D4 | Move/start/cancel under API-4 | No such routes merged (no `cards.move`/`start`/`cancel` rows), though `cards:write`'s label says "Create, update, move, start and cancel cards" | `operations.ts`, `scopes.ts:64` |
| D5 | Audit `org_api_log`; operator is a `user` actor | Merged as API-1 (`org_api_keys`, `org_api_log`); public envelope `actor.kind = 'key'` | `org-keys.ts`, `feed.ts` |
| D6 | Guide in `docs/API.md` | Guide in `USER-GUIDE.md` 4.34, index `docs/api/README.md` | this design |
| D7 | API-6 E2E covers every never-list action and a signed webhook | One never-list field, a missing scope, revocation; events via stream and replay | this design 3.6 |
| D8 | One operator name `"<name> (API key)"` | Events and thread show `"<name> (API key)"`; `GET /me` `operator.name` and the key list `operator` say `"api-key:<name>"` | `projections/api-keys.ts`, `scopes.ts:98` |
| D9 | The table is the single source; a registered route not in the table fails a test | `events.list`, `events.stream`, `webhooks.list`, `webhooks.get`, `webhooks.deliveries.list` are routes without table rows; the document covers them through `DOC_ONLY_OPERATIONS` | `public-api-events.ts` |
| D10 | Responses described by zod schemas | Response DTOs are TypeScript interfaces; the document uses checked zod mirrors | `read.ts` |

Follow-ups (suggested to the backlog by the architect on 2026-12-22, not fixed here): move the five event/webhook reads
into `PUBLIC_API_OPERATIONS` (D9); one operator name for a key (D8).

## 7. Build steps (in order)

0. **Gate.** Link the API-1 report (`docs/investigations/GWP-401-…`, commit 35b5c64) in the thread with `aom comment`,
   citing the CEO decision of 2026-12-20. `aom card facts`: all dependencies merged.
1. `aom devops install pnpm add @seriousme/openapi-schema-validator --dev` for `apps/server` (confirm 3.1 support).
2. Re-read `packages/shared/src/public-api/*`, `apps/server/src/routes/public-api*.ts` and `routes/public-api/*`;
   confirm section 2.2 and post the differences (section 6).
3. `openapi-docs.ts` (mirrors + checks, doc map, doc-only rows), `openapi.ts`, exports, the test,
   `UPDATE_OPENAPI=1` to write `docs/api/openapi.json`, then the test without it. Read the generated file once by eye.
4. `docs/api/README.md`.
5. Guide build: fences, link check, CSS, `parseGuide`/`structural`; their tests.
6. Section 4.34 and the two pointers; run the examples on a local server if DevOps provides one;
   `assemble-guide.mjs`.
7. Typecheck, lint, unit tests of `@aom/shared` and `@aom/server` (with the hang limit). Leave e2e to the tester and
   name `e2e/tests/api-journey.spec.ts` (new, tester) in the handoff.

## 8. Assumptions, checked against the merged code on 2026-12-22

| # | Assumption | Result | What the design does now |
| --- | --- | --- | --- |
| A1 | `PUBLIC_API_OPERATIONS` with op id, method, path, scope, rate class, write flag | **Partly.** The shape holds (write = `rateClass: 'write'`, plus `action`, `never`), but five event/webhook read routes have no row | `DOC_ONLY_OPERATIONS` in `openapi-docs.ts`; coverage test both ways; D9 and a backlog suggestion |
| A2 | The table has no request/response schemas, so a doc map is needed | Holds | Doc map carries responses and success status; request/query/path shapes come from the registered routes |
| A3 | Public DTO zod schemas exported from shared | **Does not hold.** Request schemas are zod; responses are TS interfaces | Zod mirrors in `openapi-docs.ts` with a compile-time two-way check; no bug card needed (the types exist) |
| A4 | `publicApiRoutes(ctx)` registers every key route, no DB at registration | **Partly.** No DB at registration holds; but three plugins (`publicApiRoutes`, `publicApiAdaRoutes`, `publicApiRunRoutes`) | The collector registers all three; `hasRoute` on `createApp` and the source scan catch a fourth |
| A5 | `PublicEventSchema` (union on `type`), `PUBLIC_EVENT_TYPES`, stream and replay | **Partly.** Types, stream and replay hold; `PublicEventSchema` is the envelope with `data: record`, per-type data in `PUBLIC_EVENT_DATA` | Generator builds `Event.<type>` and the `oneOf` itself |
| A6 | Event actor `kind 'key'`, name `'<key name> (API key)'` | Holds for events. `GET /me` says `api-key:<name>` | e2e step 0 expects `api-key:devbox`; guide names both; D8 |
| A7 | Owner manages keys over HTTP with session + step-up, secret once | Holds (`POST /api/org/api-keys` owner + step-up → `{ key, secret }`; revoke admin) | — |
| A8 | `desk:answer:environment` answers `environment_problem`; `GET /desk` has `keyMayAct` | Holds | — |
| A9 | `POST /cards` takes `repoId`, `specify`; `PATCH completionAction` → 403 `never_by_key`/`card_governance` | Holds | — |
| A10 | Backlog add and drop paths | Holds | — |
| A11 | `GET /projects/{id}/ci` and `/deploys` | Holds (also `/ci/runs`, `/environments`) | — |

## 9. Risks

- **Size.** Generator, doc map with ~20 response mirrors and ~45 entries, the test, ~250 guide lines, assembler and
  parser changes: well over 200 hand-written lines. Recorded as large.
- **Mirror drift.** A response interface changes and the mirror does not: the compile-time check fails `pnpm typecheck`.
  Inline write responses rely on the route tests' assertions.
- **zod → JSON Schema edge cases.** `unrepresentable: 'any'`, then replace any `{}` on a public field.
- **Doc-only rows** can drift from `public-api-events.ts`; the routes → document test catches a new route, not a scope
  change of these five. Moving them into the table (follow-up) closes that.
- **PDF build** needs Chromium; `guide.html` and the link check do not.
- **Flaky stream reads** in e2e: timeouts, assert on content not order, cross-check with replay.
