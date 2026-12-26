# API-4a: /api/v1 write foundation (idempotency keys and the server-side never-list)

Status: design, revised after API-2 (GWP-402) landed (merge `caa335e61`). Source of truth: the API-1 design
`docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md` (architect-checked, section 14).
Where this card and API-1 differ, API-1 wins; each difference is listed in section 3. Section 0 records what the
landed API-2 code changed in this design; the other sections are already updated.

## 0. Assumption review against the landed API-2 code (2026-12-21)

| # | Assumption | Verdict | What landed, and what this design now says |
| --- | --- | --- | --- |
| A1 | API-2 builds the `api_idempotency` table, migration and store | **Partly wrong** | Table and migration landed (`apps/server/migrations/3058_org_api_keys.sql`, columns exactly as API-1 7.3; `projections/rebuild.ts` preserves the rows). **No store code and no idempotency tests landed**: nothing claims, finishes, replays or sweeps. This card builds the store `apps/server/src/api-keys/idempotency.ts` on the existing table. **No new migration.** |
| A2 | `authenticateOrgKey` returns key and operator user, does API-1 3.4 steps 1-8 and the audit row; a test helper creates org keys | **Partly wrong** | `authenticateOrgKey(ctx, req, reply, { operation, scope, rateClass })` is in `apps/server/src/commands/org-keys.ts` (not `api-keys/core.ts`). It returns `OrgKeyAuth` (`keyId, orgId, scopes, effectiveScopes, projectIds, cardAccess, operatorUserId, ...`), **not** the operator user: get the user with `operatorOf(ctx, key)` (`commands/org-key-actions.ts`). It does no project check (`assertKeyProject` is separate). It inserts the `org_api_log` row with `status = 0`; `logOrgApiRequest(ctx, req, status)` fills **only the status** in `onSend`, never `code`. Refusals inside the guard (`noteRefusal`) write their own log row with `code` **and** may append an `OrgApiKeyRefused` event. The rate counter counts `status < 400` rows, so stored-2xx replays would count. **No shared test helper**: `test/org-api-writes.test.ts` mints keys through `POST /api/org/api-keys` with the owner cookie in a local `mint`. Changes: sections 6.2, 6.6, 7 |
| A3 | `authenticateOrgKey` can run without claiming the idempotency key | **Holds** | It does no idempotency at all; the claim is this card's own function, called after the never checks. No deferred option is needed. |
| A4 | API-2 creates `operations.ts`, `scopes.ts`, `never.ts` and the API-1 7.4 error codes | **Partly wrong** | `packages/shared/src/public-api/scopes.ts` (`API_SCOPES`, `ApiScope`, `effectiveScopes`) and `never.ts` (`keyMayCloseDeskItem`, `NeverReason` = 7 never codes + `not_environment`, `NEVER_REASON_TEXT`, `KEY_NEVER_SUBKINDS`) landed. **`operations.ts` / `PUBLIC_API_OPERATIONS` did not land**, and there are **no shared error-code constants** (`never_by_key` is a string literal in `org-key-actions.ts`). This card creates `operations.ts` and `errors.ts` in `packages/shared/src/public-api/` (6.1). |
| A5 | Blog `gwk_` keys stay separate; `routes/blog-api.ts` behaves as today | **Holds** | `routes/blog-api.ts`, `commands/blog-keys.ts` and `docs/BLOG-API.md` are unchanged by API-2. The blog key core was **not** moved: `api-keys/core.ts` holds org-key code only; its `parseBearer` reports a `gwk_` token on an org route as `401 wrong_key_kind`. The four-route Blog allow-list stays as designed. |

**New fact not covered by an assumption (it changes the guard):** API-2 landed five real key-authenticated writes,
hand-registered in `apps/server/src/routes/public-api.ts` (`publicApiRoutes`), without `Idempotency-Key`:
`POST /api/v1/cards/:card/comments`, `POST /api/v1/projects/:projectId/backlog`, `POST /api/v1/desk/:itemId/answer`,
`/resolve`, `/dismiss` (the GWP-402 design said: build them now, "leave the extension to the later card"). A guard that
refuses every `/api/v1` write not made through `registerWrite` would make `createApp` fail. This card **does not move
them** (no real endpoint work here; requiring the header would break `test/org-api-writes.test.ts` and the E2E spec of
`48b8ee7f3`). They go on a second frozen allow-list, each tagged with the card that moves it onto `registerWrite`:
comments -> API-4b (GWP-428); backlog add and the three Desk writes -> API-4c (GWP-429). See 6.3.

**File layout:** `apps/server/src/routes/public-api.ts` is a file, so the new route modules are flat files next to it
(`routes/public-api-write.ts`, `routes/public-api-guard.ts`) instead of a `routes/public-api/` directory.

## 1. The question

Build the shared layer every later `/api/v1` write endpoint (API-4b to API-4e) uses, before any new write endpoint exists:

1. a write pipeline: authenticate the key -> scope -> never-list -> idempotency -> the existing server command (never a direct DB write);
2. `Idempotency-Key` on every POST/PATCH/DELETE: stored per key with a request hash and the response; replay returns the stored response; a different request is refused; keys expire;
3. one declarative server-side never-list, word for word from API-1, checked on every write before the command, impossible to switch off;
4. a registration helper: a write route must declare its scope and its action, otherwise startup or a test fails;
5. the Blog agent API under `/api/v1` keeps working unchanged.

## 2. What API-1 decides (the parts this card builds on)

| Topic | API-1 | Section |
| --- | --- | --- |
| Keys | `gwo_` org keys, `org_api_keys`, `org_api_log`; blog `gwk_` keys separate | D1, 3, 9 |
| Who acts | the key's **operator user** (`users.kind = 'operator'`, org Member); every command is called with that user (landed: `operatorOf(ctx, key)`) | D2, 3.3 |
| Auth order | bearer -> key kind -> lookup/revoked/expired -> IP -> org active -> scope (403 `insufficient_scope`, `details.required`) -> project (404) -> rate limit (429) -> **idempotency** -> audit row -> handler. Landed `authenticateOrgKey` does all but project and idempotency | 3.4 |
| Operations | one table `PUBLIC_API_OPERATIONS` in `packages/shared/src/public-api/operations.ts` is the single source for route registration, scope, rate class, idempotency rule and OpenAPI | D8 |
| Router | new first path segments only `me, projects, cards, desk, backlog, ada, events, webhooks`; nothing new under `/api/v1/blog` or `/api/v1/social` | 2 |
| Never-list | 10 codes (5.1), refused with **403 `never_by_key`**, `details.reason` = code, message "Only the owner can do this, in Guildwise" (plus where) | 5.1 |
| Desk gate | pure `keyMayCloseDeskItem(facts, scopes): NeverReason \| null` (landed); `not_environment` answers 403 `insufficient_scope` | 5.2 |
| Idempotency | header `Idempotency-Key`, 1..128 chars `[A-Za-z0-9_.:-]`, **required** on every POST/PATCH/DELETE (400 `idempotency_key_required`); table `api_idempotency` (landed, 3058); hash = sha256 of method, route template, path params, canonical JSON body; row `in_flight` before the handler, finished in `onSend`; kept **24 h**; replay returns stored status and body byte for byte with `Idempotent-Replayed: true`, not rate counted, audited as replay; different request **422 `idempotency_key_reused`**; still running **409 `idempotency_in_progress`** + `Retry-After: 1`; stores 2xx and 4xx except 401, 429 and 409 in-progress; 5xx deletes the row | 7.3 |
| Errors | `{ error: { code, message, details? } }` (`HttpError`, `errors.ts`); common codes incl. `passkey_not_accepted` (400) | 7.4 |

## 3. Differences between this card and API-1 (API-1 wins; noted on the card)

1. **Same key, different body**: card says "conflict error"; API-1 says **422 `idempotency_key_reused`**. Build 422. (409 is only `idempotency_in_progress`.)
2. **Never-list error code**: card says "a stable error code"; API-1 fixes it: 403 `never_by_key` + `details.reason`.
3. **Idempotency storage owner**: API-1 section 13 gave table and store to API-2. The table landed, the store did not; this card builds the store on the existing table (section 0, A1). No migration.
4. **Route registration**: the helper takes an operation id from `PUBLIC_API_OPERATIONS` (created here, A4) plus the handler; the row carries scope, rate class, `action` and `never`.
5. **Order never-list vs idempotency**: the **static** never checks and the classifier run before the claim, so a refusal stores nothing and a retry with the same key is refused again identically. The Desk commands keep their own gate (`gate()` in `org-key-actions.ts`), as API-1 5.2 requires.
6. **"Leaves the database unchanged"**: API-1 audits **every** call in `org_api_log`. "Unchanged" means: no domain row and no event changed and no `api_idempotency` row; exactly one new `org_api_log` row with `status = 403` and `code = 'never_by_key'` (needs the `code` fill of 6.6); `org_api_keys.last_used_at`/`last_ip` may move (the guard updates them, throttled to once a minute).

## 4. Findings in the current code (after API-2)

- `routes/blog-api.ts`: Blog writes `POST /api/v1/blog/posts`, `PATCH /api/v1/blog/posts/:slug`, `POST /api/v1/blog/posts/:slug/publish`, `POST /api/v1/blog/posts/:slug/share`; `authenticateKey` from `commands/blog-keys.ts`; no `Idempotency-Key`. Unchanged by API-2.
- `routes/public-api.ts`: `orgApiKeyRoutes` (session-only `/api/org/api-keys*`) and `publicApiRoutes` (`GET /api/v1/me` + the five API-2 writes above). `publicApiRoutes` adds an **encapsulated** `onSend` hook calling `logOrgApiRequest`; routes registered in another plugin (a test `ServerExtension`, or a later card's own plugin) do **not** get it.
- `app.ts`: first `app.register(...)` at about line 582 (`cookie`); `blogApiRoutes`, `orgApiKeyRoutes`, `publicApiRoutes` at about 741-743; extension routes after (`for (const r of e.routes ?? []) await app.register(r(ctx))`, about 748).
- `commands/org-keys.ts`: `authenticateOrgKey`, `logOrgApiRequest`, `assertKeyProject`, `OrgKeyAuth`, `OrgOperation`, the `RATE` table (write: 30/min, 500/h) counted from `org_api_log` rows with `status < 400`.
- `commands/org-key-actions.ts`: `operatorOf`, `deskRefusalForKey`, the Desk `gate` (already throws 403 `never_by_key` with `details.reason`).
- `dispatcher/reaper.ts`: the periodic hygiene loop (calls `pruneRunnerInbox`); the idempotency sweep goes next to it.
- `errors.ts`: `HttpError(status, code, message, details)`; the global handler in `app.ts` renders it.
- `containsPlaintextKey` exists in `@aom/shared` (secrets safety net, 6.2).

## 5. Options compared

### 5.1 How write routes are registered
| Option | For | Against |
| --- | --- | --- |
| A. Each route calls helpers itself (blog / API-2 style) | familiar | a route can skip the never check; "cannot register without action" is not enforceable |
| **B. `registerWrite(op, handler)` driven by `PUBLIC_API_OPERATIONS`, plus an `onRoute` guard** | order fixed in one place; the table is the single source; the guard refuses any hand-written `/api/v1` write | one more abstraction; the API-2 writes need a temporary allow-list |
| C. one global `preHandler` on `/api/v1/*` | catches all | looks up the action by URL at runtime; weak typing; duplicates the table |

**Choose B.**

### 5.2 How the never-list is checked
Static only (operation id on a deny list) is too weak: most items depend on the target. **Choose static + declared
per-operation checks** (denied actions, forbidden body fields, `passkey` field, a target classifier reading stored rows).

### 5.3 Idempotency store
Postgres table as API-1 7.3 says (already migrated). In-memory is wrong with more than one instance and loses replays on deploy.

## 6. Design

### 6.1 Files

| File | Change |
| --- | --- |
| `packages/shared/src/public-api/never-list.ts` | **new**: `NEVER_BY_KEY` frozen list of the 10 items of API-1 5.1 in order (code + "Never by a key" text verbatim + "How it is enforced" text verbatim), `NeverByKeyCode`, `NEVER_BY_KEY_MESSAGE: Record<NeverByKeyCode, string>` (reuse `NEVER_REASON_TEXT` for the 7 codes it has; add `ada_authority`, `production`, `card_governance` in the same style). Type test: `Exclude<NeverReason, 'not_environment'>` extends `NeverByKeyCode`. Do not change `never.ts` behaviour |
| `packages/shared/src/public-api/operations.ts` | **new** (API-2 did not create it): `PublicApiOperation` type (`id, method, path, scope: ApiScope \| null, rateClass, action?, never?`), `PUBLIC_API_OPERATIONS` with the `me` row only (the five API-2 writes are **not** added here; 4b/4c add their rows when they move them), `DENIED_ACTIONS: Record<string, NeverByKeyCode>` (recipe approve/reject, CI check approve/grants, Ada corrections/undo/memories/standing orders/policy/involvement/pause, release from queue, rollback, publish release, key management, members, passkeys, 2FA, secrets) |
| `packages/shared/src/public-api/errors.ts` | **new**: `PUBLIC_API_ERROR` constants (`never_by_key`, `idempotency_key_required`, `idempotency_key_reused`, `idempotency_in_progress`, `idempotent_replay` (audit code only), `passkey_not_accepted`), `IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key'`, `IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed'`, `IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)`, `IDEMPOTENCY_TTL_MS = 24h`. Export all three new files from `public-api/index.ts` |
| `apps/server/src/routes/public-api-write.ts` | **new**: `registerWrite(app, ctx, opId, handler, opts?)`, `assertWriteOperation(op, opts)`, `neverByKey(code, where?)` error factory, `runStaticNeverChecks`, test-only `withTestOperations(ops)` |
| `apps/server/src/routes/public-api-guard.ts` | **new**: `guardApiV1Writes(app)` `onRoute` hook + `BLOG_V1_WRITE_ROUTES` (four, frozen) + `KEY_WRITES_PENDING_PIPELINE` (five, frozen, each with the card that moves it) |
| `apps/server/src/api-keys/idempotency.ts` | **new**: `requestHash`, `canonicalJson`, `claimIdempotency`, `finishIdempotency`, `dropIdempotency`, `sweepIdempotency` on the existing `api_idempotency` table (6.5). No migration |
| `apps/server/src/commands/org-keys.ts` | small: `logOrgApiRequest(ctx, req, status, code?)` also writes `code` (6.6); a `markOrgApiCode(req, code)` (or a field on the existing `logMarks` entry) so the pipeline records the refusal/replay code; the rate counter excludes rows with `code = 'idempotent_replay'` |
| `apps/server/src/dispatcher/reaper.ts` | call `sweepIdempotency(ctx)` next to `pruneRunnerInbox` (same `.catch` logging) |
| `apps/server/src/app.ts` | install `guardApiV1Writes(app)` before the first `app.register(...)` (before `cookie`, about line 582) |
| `apps/server/test/helpers/org-keys.ts` | **new** test helper `mintOrgKey(w, scopes, opts?)` (same call as the local `mint` in `org-api-writes.test.ts`; do not edit that file) |
| `apps/server/test/public-api-write-pipeline.test.ts` | **new** route tests (section 7) with test operations registered through the helper via a `ServerExtension` |
| `apps/server/test/public-api-never-list.test.ts` | **new** unit tests: list equals the API-1 fixture, operation validation, guard, denied actions |
| `apps/server/test/public-api-idempotency.test.ts` | **new** unit tests of the store (API-2 has none) |
| `docs/API.md` | create it with a "Writes: idempotency keys and the never-list" section (API-6 writes the full guide), and one line in the API-1 report's 7.3 and 5.1 pointing to it |

No change to `routes/blog-api.ts`, `commands/blog-keys.ts`, `docs/BLOG-API.md`, and no change to the five API-2 routes
or `org-key-actions.ts`.

### 6.2 The pipeline (order fixed in `registerWrite`)

```ts
// apps/server/src/routes/public-api-write.ts (sketch)
export type WriteHandler<Op> = (args: { ctx: Ctx; req: ReqOf<Op>; key: OrgKeyAuth; operator: SessionUser })
  => Promise<{ status?: number; body: unknown; location?: string }>;

export function registerWrite<Op extends WriteOpId>(app: TypedApp, ctx: Ctx, opId: Op, handler: WriteHandler<Op>,
  opts: { classify?: Classifier<Op> } = {}) {
  const op = operations()[opId];          // PUBLIC_API_OPERATIONS, or the test copy from withTestOperations
  assertWriteOperation(op, opts);         // throws WriteRouteError at registration -> createApp fails
  app.route({
    method: op.method, url: toFastifyPath(op.path), schema: op.schema,
    config: { publicApiWrite: { opId, action: op.action, scope: op.scope } },   // marker the guard checks
    onSend: async (req, reply, payload) => {          // route-level: works in any plugin (see 4, encapsulation)
      await finishIdempotency(ctx, req, reply.statusCode, payload);
      await logOrgApiRequest(ctx, req, reply.statusCode, codeOf(req));
      return payload;
    },
    handler: async (req, reply) => {
      const key = await authenticateOrgKey(ctx, req, reply,
        { operation: op.id, scope: op.scope, rateClass: 'write' });   // landed: steps 1-8 + audit row
      runStaticNeverChecks(op, req.body);                  // denied action, forbidden fields, passkey field
      const reason = opts.classify ? await opts.classify({ ctx, req, key }) : null;   // target-dependent
      if (reason) throw neverByKey(reason, op.never?.where);
      const idem = await claimIdempotency(ctx, key, op, req);       // 400 required / 422 reused / 409 in progress / replay
      if (idem.kind === 'replay') return sendReplay(reply, idem);   // byte for byte + Idempotent-Replayed: true
      const operator = await operatorOf(ctx, key);
      const out = await handler({ ctx, req, key, operator });       // an existing command, as the operator user
      return send(reply, out);
    },
  });
}
```

Notes:
- Zod validation runs before the handler: a bad body is 400 `validation_error` and claims nothing. Scope refusal is 403 `insufficient_scope` from `authenticateOrgKey` (it writes its own refusal log row and may append an `OrgApiKeyRefused` event; that is API-2's audit, not a domain change).
- If 4b-4e register their writes inside `publicApiRoutes`, its plugin-level `onSend` also calls `logOrgApiRequest`; the call is a no-op the second time (the mark is deleted), so the double hook is harmless. The route-level `onSend` must still be there for routes registered elsewhere.
- `runStaticNeverChecks`: (a) `op.action` in `DENIED_ACTIONS` -> `never_by_key` (defence in depth; registration already refuses it); (b) any key of `op.never.forbiddenFields` present in the body -> `never_by_key` with that field's reason (API-1: `completionAction`, `decisionPolicy`, `designGate`, `ownerUserId`, `risk`, manual QA -> `card_governance`); (c) a `passkey` key anywhere in the body (deep) -> 400 `passkey_not_accepted` (API-1 5.1 `passkey_level`).
- `finishIdempotency` (route `onSend`): stores status + body for 2xx/4xx except 401, 429, 409 `idempotency_in_progress`; deletes the row for 5xx. A response matching `containsPlaintextKey` is not stored (row deleted) as a secrets safety net.
- Replays are audited with `code = 'idempotent_replay'` and are excluded from the rate counter (6.6). The rate check itself runs inside `authenticateOrgKey`, before the claim, so a replay is still refused when the key is already over its limit; that is acceptable (API-1 says replays are not counted, not that they skip the check).
- Handlers call commands only. A unit test reads the source of `routes/public-api-write.ts` and every handler module 4b-4e add and fails on `ctx.pool`, `exec(`, `one(`, `rows(`, `store.append` (cheap guard against direct DB writes). Exclude `org-key-actions.ts` and `org-keys.ts` (command layer).

### 6.3 Declaring an operation and the guard

```ts
type NeverCheckDecl = {
  /** Body fields that are never accepted from a key, and the never-list code each one hits. */
  forbiddenFields?: Record<string, NeverByKeyCode>;
  /** The target-dependent codes this route can hit; the route must pass a classify function for them. */
  targetCodes?: NeverByKeyCode[];
  /** Where the owner does it instead, appended to the message ("... in Guildwise, on the Desk"). */
  where?: string;
};
```

`assertWriteOperation(op, opts)` throws `WriteRouteError` when:
- the operation is not in the table, or its method is not POST/PUT/PATCH/DELETE;
- `action` is missing or empty, or `scope` is null or not in `API_SCOPES`;
- `action` is in `DENIED_ACTIONS`;
- `never.targetCodes` is non-empty and no `classify` is passed (or the reverse);
- the path starts with `/api/v1/blog` or `/api/v1/social`, or its first segment is not one of API-1's eight;
- `opts` or `op.never` has an unknown key (so a `bypassNever: true` cannot be smuggled in).

`guardApiV1Writes(app)`: `app.addHook('onRoute', r => ...)` installed first in `createApp`. Every route with a write
method under `/api/v1/` must carry `config.publicApiWrite` (set only by `registerWrite`) or match one of two frozen
allow-lists (method + exact URL template):
- `BLOG_V1_WRITE_ROUTES`: the four Blog writes (permanent);
- `KEY_WRITES_PENDING_PIPELINE`: the five API-2 writes, each with its owner card: `POST /api/v1/cards/:card/comments`
  (API-4b), `POST /api/v1/projects/:projectId/backlog`, `POST /api/v1/desk/:itemId/answer`, `/resolve`, `/dismiss`
  (API-4c). A unit test pins the exact contents, so the list can only shrink; 4b/4c remove their entries when they
  re-register the routes with `registerWrite` (which also makes `Idempotency-Key` required there).

Anything else throws `WriteRouteError('... must be registered with registerWrite and declare an action')`, so `createApp`
rejects. A unit test also asserts every write row of `PUBLIC_API_OPERATIONS` has `action`.

### 6.4 The never-list (`packages/shared/src/public-api/never-list.ts`)

```ts
export const NEVER_BY_KEY = Object.freeze([
  { code: 'owner_reserved', never: '<API-1 5.1 text, verbatim>', enforced: '<API-1 5.1 text, verbatim>' },
  // ... in API-1 order
] as const);
export type NeverByKeyCode = (typeof NEVER_BY_KEY)[number]['code'];
```

The 10 codes, in API-1 5.1 order (texts copied verbatim from the table by the builder):

| Code | Kind of check in this layer | Test route for the per-item test |
| --- | --- | --- |
| `owner_reserved` | target (Desk item reserved key; also `completionAction` field; `mass_cancel`; `finalize_merge` move) | classify returns it |
| `involvement_owner` | target (Desk item kind the owner keeps) | classify returns it |
| `recipe_approval` | denied actions + target (`KEY_NEVER_SUBKINDS`) | registering action `delivery.recipe.approve` fails; classify returns it |
| `security_approval` | denied actions + target (level `grant`/`secret_access`/`step_up`) | registering `keys.create` fails; classify returns it |
| `passkey_level` | target (level `passkey`) + body `passkey` field -> 400 `passkey_not_accepted` | classify returns it; body with `passkey` -> 400 |
| `plan_approval` | target (level reason `plan`) | classify returns it |
| `ada_authority` | denied actions (`ceo.corrections`, `ceo.undo`, memories, standing orders, policy, involvement, pause) | registering fails; route with classify returns it |
| `production` | denied actions (release from queue, rollback, publish release) + target (production deploy target) | registering `deploy.release` fails; classify returns it |
| `budget_extension` | target (`stop_loss`, `tester_loop`, `size_exception`) | classify returns it |
| `card_governance` | forbidden body fields (`completionAction`, `decisionPolicy`, `designGate`, `ownerUserId`, `risk`, and the manual-QA field; the builder confirms its exact property name in the card schema) + project check (404) | test op declaring `forbiddenFields`; body with each field -> 403 |

Rules: `NEVER_BY_KEY`, `DENIED_ACTIONS` and the checks read no header, query parameter, body flag, key scope, config
value or environment variable to decide whether to apply; `registerWrite` has no option to skip them; `classify` reads
the request only to find the target id and decides from stored rows (`deskRefusalForKey` in `org-key-actions.ts` is
the Desk classifier 4c plugs in). `not_environment` maps to 403 `insufficient_scope`, not `never_by_key` (API-1 5.2).

### 6.5 Idempotency store (built here, on the landed table)

Exactly API-1 7.3. Implementation notes:
1. Header missing -> 400 `idempotency_key_required`; fails `IdempotencyKeySchema` -> 400 `validation_error` with `details.field = 'Idempotency-Key'`.
2. `request_hash = sha256(method + '\n' + routeTemplate + '\n' + canonicalJson(params) + '\n' + canonicalJson(body ?? null))`; canonical JSON = sorted keys, no whitespace, so key order is not a different request.
3. Claim in one statement: `INSERT ... VALUES (key_id, idem_key, hash, 'in_flight', now, now + 24h) ON CONFLICT (key_id, idem_key) DO UPDATE SET <EXCLUDED> WHERE api_idempotency.expires_at <= now RETURNING *`. Row returned -> run. No row -> read the existing row: hash differs -> 422 `idempotency_key_reused`; `in_flight` -> 409 `idempotency_in_progress` + `Retry-After: 1`; `done` -> replay. Use `ctx.clock.now()` (tests move the clock).
4. A stuck `in_flight` row (crash after the command, before `onSend`) blocks the key until it expires (24 h); the client uses a new key. **Never retake an `in_flight` row** before expiry (that would risk running the command twice). Document it in the guide.
5. Only the hash and the response are stored: no request body, no headers, no secret. `key_id` is in the primary key, so one key cannot see or replay another key's entry. Expired rows count as absent before the sweep deletes them.
6. The claim mark (key id + idem key) is kept per request (a `WeakMap<FastifyRequest, ...>`, like `logMarks`) so `finishIdempotency` in `onSend` knows which row to finish; a request without a mark (refused before the claim) finishes nothing.

### 6.6 Audit code fill (small change in `org-keys.ts`)

Today a refusal after `authenticateOrgKey` succeeded leaves `org_api_log.code` null (only `status` is filled). Add an
optional `code` to `logOrgApiRequest` and set it from the pipeline: the `HttpError.code` of a refusal thrown in
`registerWrite` (never_by_key, idempotency_key_required, idempotency_key_reused, idempotency_in_progress,
passkey_not_accepted, validation errors raised in the handler) and `idempotent_replay` for a replay. Rate counter query:
add `AND code IS DISTINCT FROM 'idempotent_replay'`. Existing API-2 routes pass no code; their behaviour is unchanged.

## 7. Acceptance criteria -> design and tests

Test operations: the test adds rows through the test-only `withTestOperations(ops)` (exported from
`public-api-write.ts`; refuses any op whose action is in `DENIED_ACTIONS`) and registers them with `registerWrite`
inside a `ServerExtension.routes` entry passed to `createApp`. Paths use an allowed first segment, e.g.
`POST /api/v1/cards/__test/echo` (must not collide with `/api/v1/cards/:card/comments`). Keys come from the new
`test/helpers/org-keys.ts` `mintOrgKey` (owner cookie, `POST /api/org/api-keys`).

| AC | Where | Test |
| --- | --- | --- |
| Same key + body twice runs once, identical response | 6.2, 6.5 | handler is a `vi.fn` returning `{ status: 201, body: { n: n++ } }`; two calls -> spy called once, status and raw body equal, second has `Idempotent-Replayed: true`; also the same body with other key order replays; the replay's `org_api_log` row has `code = 'idempotent_replay'` |
| Same key, different body -> refused, runs nothing | 6.5 step 3 | **422 `idempotency_key_reused`** (API-1; see 3.1), spy still 1 call; same key, same body, other route -> 422 too |
| Key of one caller not replayed for another | PK `(key_id, idem_key)` | key A then key B, same header and body -> spy called twice, B gets its own response |
| Every never-list item refused, DB unchanged, one test per item | 6.4 | `it.each(NEVER_BY_KEY)`: a test op whose `classify` returns the code (or the body field that triggers it); the handler would insert a row and append an event. Assert 403 `never_by_key`, `details.reason` = code, spy not called, counts of `events`, the test table and `api_idempotency` unchanged, exactly one new `org_api_log` row with `status = 403`, `code = 'never_by_key'` (6.6). Ignore `org_api_keys.last_used_at`. Plus: `NEVER_BY_KEY` codes and texts equal a fixture copied from API-1 5.1 |
| No header, query or scope bypasses | 6.3, 6.4 | per item: headers `X-Never-List: off`, `X-Override: true`, `?never=off&force=true&override=1`, a key with every scope in `API_SCOPES` -> still 403. Unit: `registerWrite(..., { bypassNever: true })` and an op with `never.disabled` throw |
| Registering a write without an action fails | `assertWriteOperation` + guard | op without `action`, with a denied action, with an unknown scope, with `targetCodes` and no `classify` -> throw; `createApp` with an extension registering a raw `app.post('/api/v1/cards/x')` rejects; default `createApp` starts (Blog list + the five API-2 writes on the pending list); the pending list's exact contents are pinned |
| Blog API tests still pass | no blog change, guard allow-list | run the existing blog API test files unchanged; also `org-api-keys.test.ts` and `org-api-writes.test.ts` unchanged and green |
| Docs | 6.1 docs row | review |
| (plan) scope refusal | `authenticateOrgKey` | key without the op's scope -> 403 `insufficient_scope`, spy not called, no `api_idempotency` row (an `OrgApiKeyRefused` event may appear: API-2's audit) |
| (plan) expiry, in-flight, 5xx, header missing | 6.5 | unit: clock past 24 h -> same key with another body runs as new; claim without finish -> 409 + `Retry-After: 1`; handler throwing -> row deleted, retry runs; no header -> 400 `idempotency_key_required`; replays not counted by the rate limiter |

## 8. Risks

- **Route-level `onSend`.** `publicApiRoutes`' hook is plugin-scoped; without the route-level hook in `registerWrite`, test routes (and 4b-4e routes in other plugins) would leave `org_api_log.status = 0` and never finish idempotency rows. Covered by the replay and never-list tests.
- **The pending allow-list.** Until 4b/4c move them, the five API-2 writes run without `Idempotency-Key` and outside `registerWrite`. Their never checks already exist (Desk `gate`, strict body schemas). The 4b/4c designs must remove their entries; the pinned-contents test makes forgetting visible.
- **Not exactly-once across a crash.** A crash between the command and `onSend` leaves `in_flight` for 24 h (6.5 step 4). Accepted, documented.
- **Guard install order.** `onRoute` must be added before any `register`; a test covers a late extension route.
- **Classifiers are the real enforcement for target items.** Each of 4b-4e must add one test per never-list code its routes can reach.

## 9. Assumptions about GWP-402 (now checked)

See section 0. A1 partly wrong (store built here), A2 partly wrong (names, operator via `operatorOf`, audit `code`, own
test helper), A3 holds, A4 partly wrong (`operations.ts` and `errors.ts` created here), A5 holds.

## 10. Not in this card

Real write endpoints (4b-4e, and API-4f for card move/start/cancel with the `finalize_merge` and `mass_cancel`
classifiers, per the CEO decision on GWP-428); moving the five API-2 writes onto `registerWrite` (4b comments, 4c
backlog add and Desk); the operator deploy requester (4e); events out (API-5); the OpenAPI file and full guide (API-6);
Guildwise-Cloud.
