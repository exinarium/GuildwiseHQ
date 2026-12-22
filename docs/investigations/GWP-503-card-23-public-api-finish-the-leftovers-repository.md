# GWP-503 Public API: finish the leftovers (design)

Repository GuildwiseHQ, target branch `development` (apps/server, packages/shared, docs). Base `56e2b70d5`.

## 1. The question

Finish what the API-1 design (GWP-401) and its build cards left open, in one card:
RateLimit headers on 2xx, one keyset paging helper, transactional key create and revoke (with the blog key core move),
a written and enforced meaning of `card_access: 'all'`, table rows for the five event and webhook read routes, one
operator name, docs for create/rotate-secret under `Idempotency-Key`, three missing tests, a rule for switching off a
quiet failing webhook, and an OpenAPI document built only from `PUBLIC_API_OPERATIONS`.

## 2. Step 0: what development already has (GWP-403, GWP-427 and their siblings)

Both GWP-403 (API-3 reads) and GWP-427 (API-4a write foundation) are merged (`aom card facts`: stage done, merged).
I checked every point of the card against the code on the base commit.

| Point | Already on development | What this card builds |
| --- | --- | --- |
| 1a RateLimit headers | 429 carries `ratelimit-limit`, `ratelimit-remaining: 0` and `retry-after` (`commands/org-keys.ts:410-421`, GWP-402) | The same two headers on every 2xx (and every other answer after the rate check). OpenAPI declares them |
| 1b keysetPage | Cursor codec (`cursor.ts`), `readCursor`/`pageOf`/`pageSorted` (`routes/public-api/paging.ts`, GWP-403). **But** four places build their own cursor (`webhooks.ts listDeliveries`, `ceo/key-chat.ts keyThreadPage`, `read-desk.ts`, `read-cards.ts` board, `read-ada.ts`) and `listDeliveries` loses microseconds (bug, section 4.2) | One `keysetPage` helper, every list route through it, the microsecond bug fixed |
| 1c transactions, blog core move | Nothing: `createOrgApiKey`, `revokeOrgApiKey`, `createApiKey`, `revokeApiKey` each run two separate statements (event append, then row, or the reverse). `api-keys/core.ts` holds only pure org-key helpers. The blog move was item 5 of GWP-402 (ledger 06e95884) and never landed | Both |
| 1d card_access 'all' | Implemented implicitly: the operator gets project role `owner` (`all`) or `manager` (`own`) (`projections/api-keys.ts:39`); not written down anywhere | Definition, docs, an explicit check, a test |
| 2 Five read rows | They exist only in `DOC_ONLY_OPERATIONS` (`openapi-docs.ts:457`); the routes authenticate with literal ids | Rows in the table, `opOf` in the routes, registration guard, coverage test |
| 3 One operator name | `/me` `operator.name`, `OrgApiKeyDto.operator`, key audit `actor` and the audit export use `api-key:<name>` (`operatorName`) | Events `actor.name`, backlog `source.operatorName`, card thread `authorName`, deploy `requestedBy` still show the user display name `<name> (API key)`; code has `operatorOf`, `type Operator`, `AuthSession['user']` |
| 4a Idempotency docs | Behaviour is already right: a response that carries a secret is never stored (`idempotency.ts:124 carriesSecret`), test `public-api-webhooks.test.ts:436`. **The docs say the opposite** (`docs/api/events.md` "Writes need an Idempotency-Key", guide 4.34, OpenAPI `IdempotencyKey` description) | Docs and OpenAPI text only; no behaviour change |
| 4b tests | `GET /api/v1/ada/report` exists (GWP-403) and is tested only for 403 and 404 (`public-api-read.test.ts:505-508`); Ada messages `GET /api/v1/ada/messages` exists (`ada.messages.list`, do not add another) | Ada report happy path, Ada event over a webhook, fractional-second cursor |
| 4c quiet subscription | `shouldAutoDisable` (50 failures or 72 h failing) is checked only when a try runs (`webhooks.ts:406-413`) | A time-driven sweep under the same rule (section 4.9) |
| 5 OpenAPI only from the table | `documentedOperations()` concatenates `PUBLIC_API_OPERATIONS` and `DOC_ONLY_OPERATIONS` | `DOC_ONLY_OPERATIONS` deleted; a test proves the source |

## 3. Findings that shape the design

1. **Transaction helper.** `withTx` / `withAppendTx` in `apps/server/src/db/tx.ts`. `ctx.store.append(inputs, { tx })`
   appends inside a caller's transaction and runs the projectors in it (`eventstore/pg-event-store.ts:56`). The
   `OrgApiKeyCreated` projector creates the operator user, its org membership and its project memberships, and the key
   row references that user, so for org keys the event goes first and the row second, both in one transaction.
2. **Fractional seconds.** Postgres keeps microseconds; a JS `Date` keeps milliseconds. `listDeliveries` writes
   `new Date(last.created_at).toISOString()` into the cursor and then asks `(created_at, id) < (cursor, id)` in DESC
   order. Rows whose time is between the truncated millisecond and the last row's real time are skipped. Example: page
   ends at `.123456`; a row at `.123300` is not on the page; the next page asks `< .123` and never returns it.
   `keyThreadPage` already does it right: it selects `to_char(created_at AT TIME ZONE 'UTC',
   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` and puts that text into the cursor. In-memory paging (`pageSorted`) is not
   affected: position and filter use the same string.
3. **Idempotency for create and rotate-secret.** `finishIdempotency` never stores a response that carries a secret
   (`gwo_`, `gwk_`, `whsec_` patterns), and drops the claim. A repeat with the same `Idempotency-Key` therefore runs again
   and returns a new secret (a second subscription on create). This is correct and stays; only the docs change.
4. **Quiet subscriptions.** `consecutive_failures` counts deliveries that failed for good (not tries);
   `failing_since` is set on the first failed try and cleared by a success. A delivery's 8 tries end after about 45 h
   (1 min + 5 min + 30 min + 2 h + 6 h + 12 h + 24 h). The 72 h check runs only on a try. So a subscription that gets one
   event, fails all 8 tries and then gets no new event stays `active` forever and the owner is never told. When a later
   event comes, its first try trips the 72 h rule; the gap is the "no further event" case.
5. **card_access.** `canManageCard` (`packages/shared/src/authz/index.ts:29`) lets a project `owner` change any card and
   a `manager` only cards it owns. Reads do not depend on the role. Comments need only a visible card. The Desk answer
   route fixes `ledger.scope` to `decision`, so the `owner` role's project standing-order power is not reachable by a key.
6. **Route registration.** `guardApiV1Writes` (`routes/public-api-guard.ts`) is installed before every plugin and sees
   every route. Today it only refuses unmarked writes; it is the natural place to refuse a `/api/v1` read without a row.
7. **Operator names.** Two forms exist: `api-key:<name>` (`operatorName`) and the operator user's display name
   `<name> (API key)`. The web uses the display name (and `CardDetail.tsx:1213` detects the suffix; the E2E spec
   `org-api-keys.spec.ts:95` looks for it), so the display name must not change.

## 4. Design

### 4.1 RateLimit headers on every answer after the rate check (1a)

`authenticateOrgKey` (`commands/org-keys.ts`): the loop over `RATE[op.rateClass]` already counts `n` per window. Keep
the smallest remaining over the windows and, when no window is full, set the same headers the 429 sets:

```ts
let tightest: { limit: number; remaining: number } | null = null;
for (const w of RATE[op.rateClass]) {
  const n = ...; // unchanged count
  if (n >= w.limit) { /* unchanged 429 path */ }
  // This request's own log row is inserted below, so it counts here.
  const remaining = Math.max(0, w.limit - n - 1);
  if (!tightest || remaining < tightest.remaining) tightest = { limit: w.limit, remaining };
}
if (tightest) {
  void reply.header('ratelimit-limit', String(tightest.limit));
  void reply.header('ratelimit-remaining', String(tightest.remaining));
}
```

- Names and meaning stay those of the 429: `ratelimit-limit` is the limit of the window nearest its limit,
  `ratelimit-remaining` the requests left in it. No new header (no `ratelimit-reset`, no `ratelimit-policy`).
- Writes have two windows (30/min, 500/h); the one with fewer left is reported, as the 429 reports the window that is
  full. Ties: the first (per minute), because `<` keeps the earlier one.
- Every route goes through `authenticateOrgKey`, so reads, writes (`registerWrite`), the SSE stream and `/me` all get
  them. Error answers after the check (404, 403 from a handler) carry them too; that is fine and documented as
  "every answer after the key check".
- OpenAPI (`openapi.ts`): add `components.headers.RateLimitLimit` and `RateLimitRemaining` (integer, description) and
  reference them in every success response's `headers` and in `Error429`. Update the `OperationDoc.location` comment.

### 4.2 One keyset helper (1b) and the fractional-second fix

Move `routes/public-api/paging.ts` to `apps/server/src/public-api/keyset.ts` (the server's public-api folder, next to
`events/`), because `ceo/key-chat.ts` and `public-api/events/webhooks.ts` must use it and should not import from
`routes/`. Delete `paging.ts`; update the imports. `filterHash`, `strAt`, `uuidAt` and `byPosition` move with it.

```ts
export type KeyPart = 'time' | 'uuid' | 'text' | 'int';
export type Position = (string | number)[];

/** The SQL for a `time` part: the column as UTC ISO text with microseconds, so a cursor never loses precision. */
export const keysetTime = (col: string): string =>
  `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export interface KeysetSpec<T> {
  /** The filters the cursor is bound to; a cursor made for other filters is 400 `invalid_cursor`. */
  filters: Record<string, unknown>;
  /** Kind of each position value; `time` is ISO UTC with up to 6 fractional digits, `uuid` a uuid. */
  shape: readonly KeyPart[];
  positionOf: (row: T) => Position;
}

/** Rows strictly after `after` (null: the first page) in list order: up to `take` (= limit + 1) rows, or
 *  `{ rows, more, resumeAt? }` when the source knows itself whether there is more (rows <= limit). `resumeAt` is
 *  where a scan stopped with rows left (the Desk lists that filter after fetching). */
export type KeysetFetch<T> = (
  after: Position | null,
  take: number,
) => Promise<T[] | { rows: T[]; more: boolean; resumeAt?: Position | null }>;

export async function keysetPage<T>(
  q: { cursor?: string | undefined; limit?: unknown },
  spec: KeysetSpec<T>,
  fetch: KeysetFetch<T>,
): Promise<Page<T>>;

/** For a list already sorted in memory by its position: the rows after `after`. */
export function afterInMemory<T>(sorted: T[], after: Position | null, positionOf: (t: T) => Position, desc: boolean): T[];
```

`keysetPage` does, in this order: `pageLimit(q.limit)`; decode the cursor, check its length, the filter hash and each
part against `shape` (a `time` must match `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$`) or 400
`invalid_cursor`; call `fetch(after, limit + 1)`; slice to `limit`; `nextCursor` = the last row's position when there
is more, else `resumeAt`, else null. The route maps `page.data` to its DTO afterwards (or `positionOf` reads the DTO).
`encodeCursor`, `decodeCursor` and `pageLimit` are then called only inside `keyset.ts`.

Routes to move onto it (each keeps its order, its filters and its response):

| Operation | File | Shape | Notes |
| --- | --- | --- | --- |
| projects.list, cards.list, backlog.list, desk.list (open) | read-projects/read-cards/read-backlog/read-desk | `['text','uuid']` or `['time','uuid']` | in memory: `afterInMemory`, replaces `pageSorted` |
| board.get column cursors | read-cards.ts | as cards.list | the per-column `nextCursor` uses the helper's encoder (export `cursorAt(position, filters)` from keyset.ts) |
| cards.thread, cards.handoffs, ci.runs, deploy.runs, ada.decided | read-cards/read-delivery/read-ada | `['uuid']` | id-anchored queries stay; adapter maps `take` to the query's limit |
| desk.list (closed), desk.history | read-desk.ts | `['time','uuid']` | the batch loops stay inside `fetch`; return `{ rows, more, resumeAt }`. Check that `listDesk closedAfter` and `encodeHistoryCursor` compare at microsecond precision; fix the same way if not |
| ada.messages.list | ceo/key-chat.ts `keyThreadPage` | `['time','uuid']` | already microsecond text; its invalid cursor becomes 400 `invalid_cursor` (was `validation_error`), say so in the changelog |
| webhooks.deliveries.list | public-api/events/webhooks.ts `listDeliveries` | `['time','uuid']` | **bug fix**: select `keysetTime('created_at') AS cursor_at`, compare `($6::timestamptz IS NULL OR (created_at, id) < ($6::timestamptz, $7::uuid))` with the text; keep `DeliveryListQuerySchema` (its `limit` max 1000 is still clamped by `pageLimit` to 200, as today). The filters (`type,status,from,to`) are bound to the cursor now; old cursors (no hash) become 400 once: changelog |
| webhooks.list | public-api-events.ts | `['time','uuid']` in memory | add `cursor` and `limit` (the read `ListQuery`); at most 10 per key, so the first page holds all of them as today |

The one exception is the event feed: `events.list` uses the public sequence number `after` (documented contract,
replay window 410, limit up to 500) and `events.stream` is not a list. They stay as they are (GWP-502 is changing the
replay floor in the same file). Write that in `keyset.ts` and in the docs, and let the source test name it.

### 4.3 Key create and revoke in one transaction, blog keys on the same core (1c)

`api-keys/core.ts` keeps its pure helpers and gets a second, clearly marked section "Key records (database)". Update
the file comment ("pure" applies to the first section only).

```ts
export type KeyTable = 'org_api_keys' | 'blog_api_keys';

/** One new key: its lifecycle events and its row commit together, or nothing is written. Events go first: a
 *  projector may create rows the key row references (the operator user of an org key). */
export async function createKeyRecord(
  ctx: Ctx,
  rec: { table: KeyTable; events: AppendInput[]; row: Record<string, unknown>; check?: (tx: Tx) => Promise<void> },
): Promise<Row>;

/** Revokes a key once. The status change, its events and `linked` rows commit together; the caller gets the row only
 *  after the commit, so a key reported revoked is refused on the next request. null: no such key. */
export async function revokeKeyRecord(
  ctx: Ctx,
  rec: {
    table: KeyTable;
    id: string;
    orgId?: string;            // org keys: only a key of this organization
    at: Date;
    set?: Record<string, unknown>; // extra columns, e.g. { revoked_by: by.id } for org keys
    events: (row: Row) => AppendInput[];
    linked?: (tx: Tx, row: Row) => Promise<void>;
  },
): Promise<{ row: Row; changed: boolean } | null>;

export function newBlogKeySecret(): NewKeySecret; // gwk_ + randomToken(32), prefix 8 chars, sha256
```

- Both run in `withAppendTx(ctx.pool, ...)` (append lock first, so the row lock and the append lock are always taken
  in the same order) and append with `ctx.store.append(events, { tx })`. `table` is a closed union: never a request
  value in SQL. Column names come from code, never from input.
- `revokeKeyRecord`: `UPDATE <table> SET revoked_at=$2, ... WHERE id=$1 [AND org_id=$3] AND revoked_at IS NULL
  RETURNING *`; no row updated → read the row (null → 404 by the caller; revoked already → `changed: false`, no event,
  as today: revoke stays idempotent).
- `createOrgApiKey`: validation as today; the name-taken check runs inside the transaction (`check`); events
  `[OrgApiKeyCreated]`, row as today. `revokeOrgApiKey`: `set: { revoked_by }`, events `[OrgApiKeyRevoked]`, and
  `linked`: `UPDATE api_webhooks SET status='disabled', disabled_reason='key_revoked', updated_at=$2 WHERE key_id=$1
  AND status='active'` (what fan-out does lazily today, now in the same commit, so no delivery is claimed after the
  revoke).
- `commands/blog-keys.ts`: `createApiKey` and `revokeApiKey` keep their names and signatures (callers in
  `routes/blog-platform.ts` unchanged) and call the core (`table: 'blog_api_keys'`, events `ApiKeyCreated` /
  `ApiKeyRevoked`, secret from `newBlogKeySecret`). `authenticateKey` uses the core's `checkLife` and `checkIp` (same
  codes and messages as today); the blog scope check, rate limits, `blog_api_log` and `assertPostCap` stay in
  `blog-keys.ts` (they are blog-only).

### 4.4 What card_access 'all' means (1d)

Definition (goes into the guide 4.34 and `docs/api/README.md`):

> `cardAccess` decides only which cards a key may **change**. A key reaches only the projects in its `projectIds`;
> anything else is 404. With `all`, the key may change every card in those projects, whoever created it. With `own`
> (the default), it may change only the cards its own operator created; another card is 403 `forbidden`. Reading
> (board, cards, threads, handoffs, diffs) and commenting are the same for both values: every card of the key's
> projects. `cardAccess` never adds a project, an organization-level item, a project setting or member management,
> and it never lifts a scope or the never-list.

Code:
- `packages/shared/src/public-api/scopes.ts`: `export const keyMayChangeCard = (k: { cardAccess: 'own' | 'all';
  operatorUserId: string }, cardOwnerUserId: string | null): boolean => k.cardAccess === 'all' ||
  cardOwnerUserId === k.operatorUserId;` plus a short doc comment with the definition.
- `routes/public-api/write-cards.ts` `cards.update`: after `cardSubject`, `if (!keyMayChangeCard(key,
  card.owner_user_id)) throw new HttpError(403, 'forbidden', "this key may change only the cards it created (card
  access 'own')")`. This makes the rule the API's own, not a side effect of the project role. Any later card-changing
  route (API-4f move/start/cancel) must call it too: say so in the comment.
- The project role stays (`owner` for `all`, `manager` for `own`); write in `projections/api-keys.ts` that the role
  implements `keyMayChangeCard` for the web commands and gives the key nothing else, because every key action goes
  through a table route.

### 4.5 The five read rows, and no route without a row (2, 5)

- Move the five rows from `DOC_ONLY_OPERATIONS` into `PUBLIC_API_OPERATIONS` unchanged: `events.list` GET
  `/api/v1/events`, `events.stream` GET `/api/v1/events/stream`, `webhooks.list` GET `/api/v1/webhooks`,
  `webhooks.get` GET `/api/v1/webhooks/{id}`, `webhooks.deliveries.list` GET `/api/v1/webhooks/{id}/deliveries`, all
  scope `events:subscribe`, rate class `read`. Use the `read()` helper.
- `public-api-events.ts`: `authenticateOrgKey(ctx, req, reply, opOf('events.list'))` etc.; drop the local `auth`
  helper with its hard-coded scope.
- Delete `DOC_ONLY_OPERATIONS` and `documentedOperations`; `buildOpenApiDocument` iterates
  `Object.values(PUBLIC_API_OPERATIONS)`. Keep `PUBLIC_API_DOCS` (texts and response schemas per id: not a route
  list) and make `buildOpenApiDocument` also throw when `PUBLIC_API_DOCS` has an id with no table row.
- Registration guard (`routes/public-api-guard.ts`): `checkApiV1Route` also refuses any non-HEAD route under
  `/api/v1/` (outside `/api/v1/blog` and `/api/v1/social`) whose `METHOD url` matches no row
  (`toRouterPath(op.path)`), including the test rows of `withTestOperations`. `createApp` then fails for a key route
  without a row. Message: `GET /api/v1/x has no row in PUBLIC_API_OPERATIONS`.
- Optional, for clarity: rename the zod helper `pageOf` in `openapi-docs.ts` to `pageSchemaOf` (it clashes by name
  with the server's old `pageOf`).

### 4.6 One operator name (3)

Decision: the concept is **operator**; its public name is `api-key:<key name>`, built only by `operatorName()`.

- Code: export `type KeyOperator = AuthSession['user']` from `commands/org-key-actions.ts`; use it in
  `public-api-write.ts` (`WriteHandler`'s `operator`) and `commands/key-runs.ts` (delete the local `type Operator`).
  `operatorOf(ctx, key)` stays the one resolver. Add `operatorNamesOf(db, userIds): Promise<Map<string, string>>`
  (one query: `users u JOIN org_api_keys k ON k.operator_user_id = u.id WHERE u.kind='operator' AND u.id = ANY($1)`,
  value `operatorName(k.name)`).
- Public responses that name a key's operator switch from the display name to `api-key:<name>` (map at the public DTO
  boundary only; stored rows and the web stay as they are):
  - events and webhook payloads: `actor.name` when `actor.kind === 'key'` (`public-api/events/feed.ts actorsFor`);
  - backlog `source.operatorName` (`routes/public-api/project-dto.ts:203`, fed from `commands/backlog.ts`; add the key
    name to the select or use `operatorNamesOf`; the web's value stays `<name> (API key)`);
  - card thread `authorName` of an operator author (`toPublicCardMessage`; `read-cards.ts` already finds the operator
    authors);
  - deploy run `requestedBy` when the requester is an operator (`project-dto.ts:162`; the requester name stored by
    `key-runs.ts` stays the display name);
  - the key's Ada thread (`toPublicThreadMessage`, `names.key`): use `operatorName(key.name)` if it names the key.
  Already right, keep: `/me operator`, `OrgApiKeyDto.operator`, key audit `actor`, audit export `actor_name`.
- Field names do not change (no field is removed or renamed), only these values. CHANGELOG (Unreleased, Changed):
  "Public API: the operator of a key is named `api-key:<name>` everywhere (event `actor.name`, backlog
  `source.operatorName`, thread `authorName`, deploy `requestedBy`); these showed `<name> (API key)` before."
- `packages/shared/src/api/blog.ts` `ApiKey` (blog keys) has no operator field and needs none: blog keys have no
  operator user. `apps/web` needs no change.

### 4.7 Docs: create and rotate-secret are not replayed (4a)

- `docs/api/events.md` "Writes need an Idempotency-Key": keep the rule, add: "Except create and rotate-secret: their
  answer carries a secret, which is never stored, so a repeated `POST /webhooks` or `POST /webhooks/{id}/rotate-secret`
  runs again even with the same `Idempotency-Key`. A retry creates a second subscription or a new secret (the earlier
  one stops working after its 24 h overlap). After a timeout, list the webhooks before you retry a create."
- Guide 4.34 (the `Idempotency-Key` paragraph): the same sentence, short.
- OpenAPI: the `IdempotencyKey` parameter description gets the exception; `webhooks.create` and `webhooks.rotate`
  descriptions in `PUBLIC_API_DOCS` say "Not replayed: a repeat with the same Idempotency-Key runs again."
- Org key creation (`POST /api/org/api-keys`) is a session route with no `Idempotency-Key`; nothing to document there.

### 4.8 The three tests (4b)

See section 6 (AC map) for where each lives.

### 4.9 Switching off a quiet subscription that keeps failing (4c)

Proposed rule (derived from the existing policy, so no new number is introduced):

> A subscription is switched off (status `disabled`, `disabledReason: 'failing'`, one Desk notice to the key's
> creator) when **50 deliveries in a row have failed**, or when it has had **no successful delivery for 72 hours since
> its first failed try**. The 72-hour rule is checked on every try and also every 5 minutes by the server, so it applies
> to a quiet subscription too. The periodic check switches a subscription off only when at least one delivery has used
> up its tries (or was refused for good) and no delivery is still waiting for a retry.

Why: the existing 72 h window already describes "keeps failing" in time, which is what matters for a low-traffic
receiver. One delivery's 8 tries span about 45 h, so a quiet subscription is switched off at the earliest 72 h after
its first failure, after at least one full retry ladder failed and with no evidence of a recovery. A busy subscription
behaves exactly as today (it already trips on a try).

Code:
- `packages/shared/src/public-api/webhook-policy.ts`: export `WEBHOOK_DISABLE_FAILURES = 50` and
  `WEBHOOK_DISABLE_FAILING_MS = 72 * 3_600_000`; `shouldAutoDisable` uses them (same formula). Add
  `isQuietFailing(h: { consecutiveFailures; failingSince; pendingDeliveries }, now) = h.consecutiveFailures >= 1 &&
  h.pendingDeliveries === 0 && shouldAutoDisable(h, now)`.
- `public-api/events/webhook-delivery-jobs.ts`: `disableQuietFailingWebhooks(ctx)`: select candidates
  (`status='active' AND consecutive_failures >= 1 AND failing_since <= now - 72h AND NOT EXISTS pending delivery`),
  then per subscription in `withTx`: `SELECT ... FOR UPDATE`, re-check `isQuietFailing`, `UPDATE api_webhooks SET
  status='disabled', disabled_reason='failing', updated_at=$2`; after the commit call `notifyDisabled` (export it from
  `webhooks.ts`). Call it from `Scheduler.runMaintenance` next to `pruneApiWebhookDeliveries` (every 5 minutes), with
  the same `.catch(log)` pattern.
- Docs: replace the auto-disable sentence in `docs/api/events.md` "Delivery" with the rule above; guide 4.34 webhooks
  bullet: one sentence; OpenAPI `webhooks.event` description: mention the rule.

## 5. Files to change

- packages/shared/src/public-api: `operations.ts` (5 rows), `openapi.ts` (table only, RateLimit headers, docs check,
  Idempotency text), `openapi-docs.ts` (delete `DOC_ONLY_OPERATIONS`, texts), `scopes.ts` (`keyMayChangeCard`),
  `webhook-policy.ts` (constants, `isQuietFailing`), shared tests (`public-api-operations.test.ts`,
  `public-api-scopes.test.ts`, a webhook-policy test).
- apps/server/src: `public-api/keyset.ts` (new, from `routes/public-api/paging.ts`, deleted), every list route in
  section 4.2, `ceo/key-chat.ts`, `public-api/events/webhooks.ts`, `public-api/events/feed.ts`,
  `public-api/events/webhook-delivery-jobs.ts`, `scheduler/scheduler.ts`, `routes/public-api-events.ts`,
  `routes/public-api-guard.ts`, `routes/public-api-write.ts`, `routes/public-api/write-cards.ts`,
  `routes/public-api/project-dto.ts`, `commands/org-keys.ts`, `commands/org-key-actions.ts`, `commands/key-runs.ts`,
  `commands/blog-keys.ts`, `commands/backlog.ts` (select only), `api-keys/core.ts`, `projections/api-keys.ts` (comment).
- docs: `docs/api/openapi.json` (regenerate: `UPDATE_OPENAPI=1 pnpm --filter @aom/server exec vitest run
  public-api-openapi`), `docs/api/README.md`, `docs/api/events.md`, `docs/USER-GUIDE.md` 4.34, `CHANGELOG.md`
  (Unreleased: Added RateLimit headers on success, Changed operator name values, Changed cursor of the deliveries
  list, Fixed deliveries paging skipped rows within one millisecond, Changed quiet subscriptions are switched off).
- No migration. No web change. No E2E spec change (the web display name is unchanged; I checked the specs for
  `operatorName`, `actor.name`, `(API key)` and rate-limit headers).

## 6. Acceptance criteria and tests

| Acceptance criterion | Design | Test (where) |
| --- | --- | --- |
| Thread lists what GWP-403/427 delivered | Section 2, posted on the card thread | — |
| 2xx carries the 429's RateLimit headers | 4.1 | `public-api-read.test.ts`: `GET /api/v1/projects` 200 has `ratelimit-limit: 120` and `ratelimit-remaining` = 119 then 118; `public-api-write-pipeline.test.ts` (or `public-api-backlog-writes`): a write 2xx has `ratelimit-limit: 30` and `ratelimit-remaining`; drive one class to 429 and assert the 429 has the same two header names |
| All list routes through one helper; paging yields every row once | 4.2 | `public-api-read.test.ts`: seed more rows than a page (e.g. backlog or deliveries, `limit=2`), walk `nextCursor` to null, assert the id set equals the seeded set with no duplicate; a source test (`public-api-openapi.test.ts` style): no file under `apps/server/src` except `public-api/keyset.ts` calls `encodeCursor`, `decodeCursor` or `pageLimit`, and every route file returning `nextCursor` imports `keysetPage` (the event feed named as the exception) |
| Create and revoke in one transaction | 4.3 | `org-api-keys.test.ts`: create with a test trigger `BEFORE INSERT ON org_api_keys WHEN (NEW.name = '<unique>')` raising: 500, and no `OrgApiKeyCreated` event, no operator user (`key-<id>@operators.invalid` / display name), no org or project membership, no key row. Revoke with a trigger `BEFORE INSERT ON events WHEN (NEW.type = 'OrgApiKeyRevoked' AND NEW.payload->>'keyId' = '<id>')` raising: 500, `revoked_at` null, operator user active, `GET /api/v1/me` with the key still 200, its webhook still active. Drop the triggers in `finally`. Plus: a normal revoke disables the key's webhooks in the same commit |
| Blog keys through the core; their tests pass | 4.3 | existing blog key tests unchanged and green (`blog-public.test.ts` and the blog platform tests); one added rollback test for `createApiKey` (trigger on `blog_api_keys`) |
| card_access 'all' documented and exact | 4.4 | `public-api-cards.test.ts`: projects P1 (in the key) and P2 (not); a person's card and the key's own card in P1, a card in P2. `all` key: PATCH person's P1 card 200, own card 200, P2 card 404, `GET /projects` lists only P1. `own` key: person's P1 card 403 `forbidden`, own card 200, P2 card 404. Both read and comment on the person's P1 card. Shared unit test of `keyMayChangeCard`. Docs check below |
| Five read rows, in OpenAPI | 4.5 | `public-api-openapi.test.ts`: each of the five ids is a table row and an `operationId` in the document with its path |
| A test fails for a key route without a row | 4.5 | `public-api-openapi.test.ts`: every collected route (`onRoute`) has a row with the same method and path; `public-api-guard` unit test: `checkApiV1Route({ method: 'GET', url: '/api/v1/nope' })` throws, blog GET passes |
| One operator name | 4.6 | contract test (`public-api-read.test.ts` or a new `public-api-operator.test.ts`): with one key, `/me operator.name`, `GET /api/org/api-keys` `operator`, the key audit `actor`, an event `actor.name` from a key action, backlog `source.operatorName`, a thread comment `authorName` all equal `api-key:<name>`; update the three existing expectations (`public-api-backlog-writes.test.ts:56`, `org-api-writes.test.ts:116`, `public-api-runs.test.ts:434`) if they read the public API |
| Docs: create/rotate-secret run again | 4.7 | docs test (below) |
| Ada report, Ada event delivery, fractional cursor | 4.8 | (1) `public-api-read.test.ts`: insert a `desk_items` row `subkind='ceo_report'`, `project_id NULL`, with `data.digest.localDate`, `resolvedByBa`, `ceo.actions` (one `recommended`, one `decided` whose `ceo_actions` row exists); `GET /api/v1/ada/report` with an `ada:read` key covering every active project: 200, `PublicAdaReportSchema.strict().parse(body)` passes, `needsYou`, `decidedForYou`, `handledByTheTeam`, `date` and `body` match the seed; `?date=` picks the right one. (2) `public-api-webhooks.test.ts`: a key with `events:subscribe` + `ada:read` over all projects subscribes to `ada.*`; produce an `ada.report_posted` event (the way `feed.ts` maps it, around line 400); `fanOutWebhooks` + `kickWebhookSender`; one hit with `x-guildwise-event: ada.report_posted`, a valid `sha256=` HMAC over `<timestamp>.<body>`, and a body that parses as `PublicEventSchema` with that type. (3) `public-api-webhooks.test.ts`: insert 7 deliveries whose `created_at` differ only in microseconds within one millisecond (`...10:00:00.123101Z` .. `.123701Z`) plus 2 in other milliseconds; page with `limit=2` to the end; every id exactly once, in `created_at DESC, id DESC` order. This test fails on the base commit. Same walk for `ada.messages.list` with microsecond-apart messages |
| Quiet subscription rule documented and tested | 4.9 | shared unit test of `isQuietFailing` and the constants; `public-api-webhooks.test.ts`: one event, receiver answers 500, drive all 8 tries (move the clock / `next_attempt_at`), still active at 71 h after the first failure when `disableQuietFailingWebhooks` runs, disabled `failing` with one Desk notice at 72 h; a subscription with a pending retry or a success inside the window stays active; the existing busy-path test (`'disables a subscription that failed for the whole window'`) still passes |
| OpenAPI built only from the table | 4.5 | `public-api-openapi.test.ts`: `Object.keys(PUBLIC_API_DOCS)` equals `Object.keys(PUBLIC_API_OPERATIONS)`; every `operationId` in the document is a table id and vice versa; the shared package exports no `DOC_ONLY_OPERATIONS`/`documentedOperations` (import check); the committed `openapi.json` matches |
| apps/server and packages/shared suites pass | — | full suites before handoff |
| Docs review (test plan 10) | 4.4, 4.7, 4.9 | a small docs test (server tests already read repo files): `docs/api/events.md` contains the create/rotate-secret sentence and the 72-hour quiet rule; `docs/api/README.md` contains the `cardAccess` definition |

## 7. Risks

- **Size.** About 700-900 changed lines across shared, server, docs and tests. Recorded as large.
- **Merge overlap.** GWP-502 edits `routes/public-api-events.ts` (replay floor): keep this card's change there to the
  `opOf` calls and `webhooks.list` paging. GWP-500/501 (same group) touch operator identity; this card changes only the
  public names and the `KeyOperator` type, not how the operator is resolved.
- **Cursor compatibility.** Existing `webhooks.deliveries.list` cursors (no filter hash) and `ada.messages.list`
  invalid-cursor errors change once; documented in the changelog. Cursors are documented as opaque.
- **Operator value change.** Clients that matched `<name> (API key)` in events or backlog see `api-key:<name>`.
  Changelog entry; no field removed.
- **Transactions and the append lock.** `withAppendTx` serialises key create/revoke with every event append for the
  short transaction; acceptable (rare admin actions). Do not call `ctx.store.append` without `{ tx }` inside it.
- **Trigger-based failure tests.** Scope every trigger to the one test row, drop it in `finally`, so parallel test
  files (GWP-504) are not affected.
- **Header on SSE.** `authenticateOrgKey` sets the headers before `reply.send(stream)`, so the stream answer carries
  them; nothing to do.
- **Revoke and webhooks.** Disabling the key's webhooks inside the revoke is the state fan-out reaches anyway; the
  web's re-enable is refused for a revoked key already (check `updateWebhook` keeps refusing it).

## 8. Recommendation

Build as designed, in this order (each step keeps the suites green): 2+5 (rows, guard, OpenAPI source) → 1a → 1b
(helper, then routes, fractional fix with its test) → 1c → 1d → 3 → 4c → docs and changelog → regenerate
`openapi.json` → full apps/server and packages/shared suites.
