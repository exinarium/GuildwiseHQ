# GWP-429 API-4c: /api/v1 write endpoints for Desk answers and backlog changes

Status: design (2026-12-20), revised after the assumption review (2026-12-22, section 0). The source of truth is the
API-1 design `docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md`. It is merged on the
working branch and was checked by the architect (its section 14). Per the CEO ruling on GWP-406 (ledger 5ce0a009),
that merged report counts as the API-1 design note.

Where this card and API-1 differ, API-1 wins. Section 3 lists each difference.

## 0. Assumption review against the landed code (2026-12-22)

GWP-402 (API-2), GWP-403 (API-3) and GWP-427 (API-4a) have landed on the working branch. Each assumption of section 9
was checked against the code:

| # | Assumption | Result | What the landed code has |
| --- | --- | --- | --- |
| A1 | `registerWrite` with a classify hook, order static → classify → idempotency → handler `{ key, operator }` | **Revised** (details) | `registerWrite(fastify, ctx, opId, handler, { classify?, schema? })` in `apps/server/src/routes/public-api-write.ts`. Order as assumed. But: (a) the classifier gets `{ ctx, req, key }`, **no `operator`**; (b) it returns `NeverByKeyCode \| null` and `registerWrite` throws `neverByKey(code, op.never.where)`; to answer `insufficient_scope` the classifier throws its own `HttpError`; (c) **there is no `errors` option**: any option other than `classify`/`schema` makes registration throw, so the 404 / `not_open` renames happen in the handler; (d) the key is `OrgKeyAuth` (`key.keyId`, `key.name`, `key.effectiveScopes: ApiScope[]`, `key.operatorUserId`), and paths in `PUBLIC_API_OPERATIONS` use the `{itemId}` form; (e) an operation that declares `never.targetCodes` must pass `classify`, and the reverse. Also: **API-2 already landed interim write routes** (see below) |
| A2 | `keyMayCloseDeskItem`, `NeverReason`, `effectiveScopes`, an `ownerKeeps` helper, `org_api_keys(...)`, `users.kind='operator'` | **Revised** (names) | All exist (`packages/shared/src/public-api/never.ts`, `scopes.ts`, migration `3058_org_api_keys.sql`). There is no separate `ownerKeeps` helper: `refusalOfDeskRow(row, key)` and `deskRefusalForKey(ctx, key, itemId)` in `apps/server/src/commands/org-key-actions.ts` already build the facts (with `ownerKeeps: () => true`, fail-closed to `passkey_level` on a throw) and return `{ reason, scope }`. **Reuse them; do not write a new `deskRefusal`** |
| A3 | `authenticateOrgKey` step 7 resolves item ids to their project (404 outside) | **Does not hold** | `authenticateOrgKey` does no subject check. API-3 added subject resolvers in `apps/server/src/routes/public-api/resolve.ts`: `projectSubject` (`project_not_found`, also checks visibility for the operator), `deskItemSubject` (`desk_item_not_found`, org-level items refused), `backlogItemSubject` (`backlog_item_not_found`). `deskRefusalForKey` does the Desk project check itself. Use these |
| A4 | `toPublicDeskItem` / `toPublicBacklogItem` | **Revised** (names) | `toDeskItem(dto, refusal)` and `toBacklogItem(dto)` in `apps/server/src/routes/public-api/project-dto.ts`; build the response as `read-desk.ts` `GET /desk/{itemId}` and `read-backlog.ts` `GET /backlog/{itemId}` do |
| A5 | `docs/API.md` with the write foundation section | Holds | Section "Writes: idempotency keys and the never-list"; its last paragraph names the interim key writes, which this card updates |
| A6 | 3058 is API-2's; take the next free number | Holds | Highest today is `3065_pr_review_step_waits.sql`; use **3066** (or the next free at build time) |
| A7 | Park/unpark and link/unlink move to API-4g | Holds | CEO decision ledger ce3ec1be: this card builds Desk answer/resolve/dismiss and backlog add/edit/drop only, **no stubs** for park or link |

**New finding: interim key writes from API-2.** `apps/server/src/routes/public-api.ts` (`publicApiRoutes`) already
registers, **outside the pipeline**, `POST /api/v1/projects/:projectId/backlog`, `POST /api/v1/desk/:itemId/answer`,
`/resolve` and `/dismiss`, calling `addBacklogItemAsKey`, `answerDeskAsKey`, `resolveDeskAsKey`, `dismissDeskAsKey`
(`commands/org-key-actions.ts`). They are on the frozen allow-list `KEY_WRITES_PENDING_PIPELINE`
(`routes/public-api-guard.ts`), each tagged **`'API-4c'`**: this card is the one that moves them. Today they have no
idempotency key, no in-transaction re-check, no outside marks, resolve and dismiss answer `{ ok: true }` (API-1 says
`DeskItem`), the answer returns the web response shape, and `addBacklogItemAsKey` skips `assertManager` with its own
`project_members` check and writes source `owner`. This card therefore **replaces** those routes (same paths, so no
client break beyond the now-required `Idempotency-Key`, which API-1 7.3 requires anyway) and removes the four
`'API-4c'` entries from `KEY_WRITES_PENDING_PIPELINE`. The list may only shrink; the test at
`apps/server/test/public-api-never-list.test.ts:117` pins it and is updated to the remaining entries.
`apps/server/test/org-api-writes.test.ts` covers the interim routes (`it` at lines 80, 106, 139); those cases are
updated to send `Idempotency-Key` and the new response shapes, not deleted.

Sections 4.3, 4.5, 4.8 and 9 below are updated accordingly. Everything else in the design stands.

## 1. The question

Through the API-4a write pipeline under `/api/v1`:

1. Let a key close Desk items only when the gate allows it. The gate is API-1 5.2, `keyMayCloseDeskItem`. The
   command's own rule also applies: `canAnswerItem` / `canAnswerCardDeskItem`, unchanged. Passkey-held items are
   always refused.
2. Make backlog changes through the existing backlog commands. The card asks for add, edit, reorder and remove, as far
   as API-1 lists them.
3. Keep side effects identical to the web app: events, ledger, thread, unblocked cards, notifications. Writes are
   idempotent per `Idempotency-Key`, never-list actions are refused with 403 `never_by_key`, and the endpoints are
   documented next to API-1.

## 2. Findings

### 2.1 What API-1 fixes for this card

| Topic | API-1 | Section |
| --- | --- | --- |
| Desk writes | `POST /desk/{itemId}/answer` `{ answer, optionId? }` (no `ledger`, no `remember`) → `{ item: DeskItem, ledgerEntryId, unblockedCardIds }`. `POST /desk/{itemId}/resolve` `{ resolution: approved\|rejected\|acknowledged, note? }` (no `editedBody`, no `passkey`) → `DeskItem`. `POST /desk/{itemId}/dismiss` `{ note? }` → `DeskItem` | 8.2 |
| Desk scopes | `desk:answer:environment` (only `ENVIRONMENT_DESK_SUBKINDS`), `desk:answer:all` (anything that passes the never-list). The gate's `not_environment` answers 403 `insufficient_scope`, not `never_by_key` | 4.1, 5.2 |
| Gate | `keyMayCloseDeskItem(facts, scopes)` runs with facts read from the server's own row inside the command's transaction, before the unchanged `answerDeskItem` / `resolveDeskItem` / `dismissDeskItem`, called as the operator user | 5.2 |
| Ledger | A key's answer is always ledger scope `decision`. `standing_order` and `remember` are not in the body (`ada_authority`) | 5.1 |
| Backlog writes | `POST /projects/{projectId}/backlog` `{ title, description?, priority?, tags? }` → 201 `BacklogItem`. `PATCH /backlog/{itemId}` `{ title?, description?, priority?, tags?, flagged? }` → `BacklogItem`. `POST /backlog/{itemId}/drop` `{ reason? }` → `BacklogItem`. Also `park`, `unpark` (new product state), `links` and `DELETE links/{cardId}` (→ API-4g) | 8.2 |
| Backlog scope | `backlog:write` | 4.1 |
| Who acts | The key's operator user (`users.kind = 'operator'`), always an organization **Member**. Project role `manager` (card access "own") or `owner` with `org_grant = false` ("all") on the key's projects only | 3.2, 3.3 |
| Project check | An item outside the key's `project_ids` → 404, never 403 | 3.4 step 7 |
| Outside content | Desk answers: `LedgerEntryAdded` payload and row carry `outside: { source: 'api_key', keyId }`. Briefs, ledger search and Ada's evidence lookups show them as untrusted, and Ada's evidence check does not count them. Backlog items: `backlog_items.source = 'api_key'` (+ key id), shown as untrusted in Ada's backlog report and BA intake. Free-text reasons are stored with `outside` | 10 |
| Errors | `{ error: { code, message, details? } }`. Codes from commands pass through unchanged (7.4). The per-operation codes are `desk_item_not_found`, `backlog_item_not_found`, `project_not_found`, `not_open` (8.2) | 7.4, 8.2 |
| Idempotency | Required on every write: replay byte for byte, 422 on a different request, 409 while in flight | 7.3 |

### 2.2 Desk code (working branch)

- `answerDeskItem(ctx, user, id, req, hooks)` (`apps/server/src/commands/desk.ts:113`) locks the visible row
  (`lockItem`, `DESK_VISIBLE`, 404 `desk item not found`). It computes `mayAct = canAnswerItem(...)`, which calls
  `canAnswerCardDeskItem` for card items. It refuses `workstation_hold` (409), not open (409 `already_answered`),
  approvals and alerts (400 `wrong_kind`), `manual_qa` (400 `use_qa_actions`), `approval_step` (400
  `use_approval_actions`), `!mayAct` (403 `forbidden`) and an unknown option (400). It then appends `QuestionAnswered`,
  `LedgerEntryAdded`, the card thread `answer` message and the merged answer notes, and runs the subkind follow-ups. After
  the commit it continues the intake, triggers the dispatcher and runs hygiene. CEO learning and `remember` run only
  when the user is the org Owner; an operator never is.
- `DeskTxHooks.withinTx(tx)` (`desk.ts:402`) exists on `answerDeskItem` and `resolveDeskItem`. It runs inside the
  command's transaction, after the row is locked and the events are built and before the commit, and a throw rolls
  everything back. `dismissDeskItem(ctx, user, id, note)` (`desk.ts:349`) has no hooks parameter yet, although
  `closeItem` supports `withinTx`.
- `resolveDeskItem` → `closeItem` → `closeLockedItemIn`. It refuses questions unless they are dismissed (`wrong_kind`),
  `!mayAct` (403), the passkey or step-up branches (`needs_passkey`, `requireStepUpToApprove`) and per-kind wrong
  resolutions.
- Passkey: `requiresPasskey` (`commands/desk-passkey.ts`) and `deskItemForPasskey` (`desk.ts`) are the passkey
  sheet's helpers. The API needs neither: the gate refuses every item with `deskLevelOf(...).level === 'passkey'`
  (first check) before any command runs. `requiresPasskey` is only a cross-check in a test (6, D5).
- `push/direct-answers.ts` and `push/desk-actions.ts` are the notification one-tap paths (token + session). They are
  not reused.
- `app.ts:591` wraps every request in `withDecisionDevice(deviceHint(req.headers))`, so without D7 a key could send
  `x-aom-device: passkey` and be recorded as a passkey decision.

### 2.3 Backlog code (working branch)

- `addBacklogItem`, `editBacklogItem`, `dropBacklogItem` (`apps/server/src/commands/backlog.ts:224/235/303`) all call
  **`assertManager`: organization Owner or Admin only** (403). Read access needs project visibility (404).
- **Conflict with API-1:** the operator user is always an org Member (API-1 3.3), so the unchanged commands refuse
  every key with 403. The interim `addBacklogItemAsKey` works around it by calling `addBacklogItemIn` directly with
  `{ kind: 'owner', user }`; there is no such workaround for edit and drop. Section 4.4 resolves it once for all three
  (decision D2).
- There is no manual order and no reorder command. The Backlog sorts by priority, then newest first (`compareBacklog`,
  `packages/shared/src/backlog/index.ts`). Reorder in the web app is a priority change, which here is `PATCH` with
  `{ priority }`. API-1 has no reorder path either.
- Source: `BacklogActor` is `owner | agent`; the column `backlog_items.source_kind` has `CHECK IN ('owner','agent')`
  (migration `2320_backlog_items.sql`), and the projection is in `projections/backlog.ts`.
- 404s: `notFound('backlog item not found')` / `notFound('project not found')` with the default code; not open is
  409 `backlog_not_open` (`backlog.ts:77-78`).
- `BacklogItemDropped` has no reason field.
- There is no park state. `read-backlog.ts` already accepts `status=parked` and returns an empty list until API-4g.

## 3. Differences between this card and API-1 (API-1 wins)

1. **Desk operations.** The card says "answer". API-1 puts answer, resolve and dismiss under the same scopes and gate,
   and the interim routes are tagged API-4c. **This card builds all three.**
2. **Backlog operations.** The card says add, edit, reorder, remove. API-1 has add, edit, drop, park/unpark and
   link/unlink, and no reorder.
   - Reorder is `PATCH` with `priority`. No separate path.
   - Remove is drop. There is no hard delete in the product.
   - **Park/unpark and link/unlink are out of scope and covered by the new card API-4g** (CEO decision, ledger
     ce3ec1be). No stub is built here. Section 8 holds their design for API-4g.
3. **Never-list code.** 403 `never_by_key` with `details.reason`. `not_environment` is 403 `insufficient_scope`.
4. **Idempotency conflict.** Same key with a different body is **422 `idempotency_key_reused`**, not 409.
5. **Answering an out-of-scope item.** The item is checked against the key's `project_ids`. An item outside them, or an
   org-level item without a project, answers **404 `desk_item_not_found`** (API-1 3.4 step 7).
6. **Error codes.** The command's 404s are renamed in the handler to the specific codes (`desk_item_not_found`,
   `backlog_item_not_found`, `project_not_found`), and `backlog_not_open` becomes `not_open`, as API-1 8.2 lists. Every
   other command code passes through unchanged.

## 4. Design

### 4.1 Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | Desk: the gate runs twice. First as `registerWrite`'s `classify` before the idempotency claim (correct error order, nothing stored), then again in `hooks.withinTx` on the row the command has locked (API-1 "inside the command's transaction"; it closes any race) | API-1 5.2 plus the pipeline order. Uses the existing hook, so the command rules do not change |
| D2 | Backlog writers: the commands accept a second writer kind, `{ kind: 'api_key', operator, keyId, keyName }`. For it, `assertManager` is replaced by `assertWriter`, which re-reads from the database that the operator is `kind = 'operator'`, its key is active, belongs to the item's org and has `backlog:write` in its effective scopes. Visibility (`loadVisibleProject` with the operator user), `assertOpen` and archived-project checks stay identical. The interim `addBacklogItemAsKey` workaround (`{ kind: 'owner' }` + own member check) is removed | API-1 gives `backlog:write` to keys and makes the operator a Member. People still need Owner/Admin (no change for the web app). Re-checking in the command means another server caller cannot use the bypass with a plain user |
| D3 | Desk who-may-answer: **no new rule**. The operator user goes through `canAnswerItem` unchanged, so a "card access: own" key answers only items on cards it owns (or under an `any_manager` policy). Project-level items need project owner, which is only "All cards" keys | Card constraint |
| D4 | Outside marks are written now for the operations of this card: ledger entry (Desk answer), Desk close note, backlog source, drop reason. Readers named by API-1 render them untrusted | API-1 10 and 13 make them part of API-4 |
| D5 | Passkey-held items are refused by the gate's first check (`passkey_level` / `security_approval`), with no route to a challenge. A `passkey` field in any body is 400 `passkey_not_accepted` (`runStaticNeverChecks`, already landed) | API-1 5.1, card constraint |
| D6 | Park/unpark and link/unlink: API-4g (decided, ledger ce3ec1be) | CEO decision |
| D7 | No new `DeskDecisionDevice`. The event actor is the operator user, named "<key> (API key)" with the operator badge (API-2). The handler wraps the command in `withDecisionDevice('computer', ...)`, so the request-wide `x-aom-device` hint (`app.ts:591`) cannot make a key's decision read as `passkey` | Small; avoids a shared enum change |
| D8 (new) | The interim API-2 routes are **replaced**, not kept beside the new ones: same paths, registered through `registerWrite`, and their entries removed from `KEY_WRITES_PENDING_PIPELINE` | The guard's list is tagged API-4c and may only shrink; two registrations of one path would fail at start-up |

### 4.2 Endpoints (operation table rows, added to `PUBLIC_API_OPERATIONS`)

| Op id / action | Method, path | Scope | `never` decl | Command | Success |
| --- | --- | --- | --- | --- | --- |
| `desk.answer` | POST `/api/v1/desk/{itemId}/answer` | `desk:answer:environment` (the gate asks for `:all` per item) | `targetCodes`: `owner_reserved`, `involvement_owner`, `recipe_approval`, `security_approval`, `passkey_level`, `plan_approval`, `budget_extension`; `where: 'on the Desk'` | `answerDeskItem` | 200 `{ item: DeskItem, ledgerEntryId, unblockedCardIds }` |
| `desk.resolve` | POST `/api/v1/desk/{itemId}/resolve` | same | same | `resolveDeskItem` | 200 `DeskItem` |
| `desk.dismiss` | POST `/api/v1/desk/{itemId}/dismiss` | same | same | `dismissDeskItem` | 200 `DeskItem` |
| `backlog.add` | POST `/api/v1/projects/{projectId}/backlog` | `backlog:write` | none | `addBacklogItemAs` (writer `api_key`) | 201 `BacklogItem`, `Location: /api/v1/backlog/{id}` |
| `backlog.edit` | PATCH `/api/v1/backlog/{itemId}` | `backlog:write` | none | `editBacklogItemAs` (writer `api_key`) | 200 `BacklogItem` |
| `backlog.drop` | POST `/api/v1/backlog/{itemId}/drop` | `backlog:write` | none | `dropBacklogItemAs` (writer `api_key`) | 200 `BacklogItem` |

Each row has `rateClass: 'write'` and `action` = the op id (`assertWriteOperation` requires both; none is in
`DENIED_ACTIONS`). Note the GET rows `backlog.list` (`/projects/{projectId}/backlog`) and `backlog.get`
(`/backlog/{itemId}`) share paths with `backlog.add` / `backlog.edit` under other methods; that is fine.

Scope for the Desk rows: the operation needs at least `desk:answer:environment` (`effectiveScopes` makes `:all` imply
it), so the key check lets either key through. The gate then returns `not_environment` for a non-environment item when
the key lacks `:all`, and the classifier turns that into 403 `insufficient_scope` with
`details.required = 'desk:answer:all'` (the exact `HttpError` the interim `gate()` in `org-key-actions.ts` throws today;
keep that text).

Request schemas, new in `packages/shared/src/public-api/` (next to the read DTOs API-3 added), all `.strict()`. The
interim inline schemas in `routes/public-api.ts` are the starting point and move here:

```ts
export const ApiAnswerDeskItemRequest = z.object({ answer: z.string().min(1).max(20000), optionId: z.string().min(1).max(200).optional() }).strict();
export const ApiResolveDeskItemRequest = z.object({ resolution: z.enum(['approved', 'rejected', 'acknowledged']), note: z.string().max(2000).optional() }).strict();
export const ApiDismissDeskItemRequest = z.object({ note: z.string().max(2000).optional() }).strict();
export const ApiAddBacklogItemRequest = CreateBacklogItemRequest.pick({ title: true, description: true, priority: true, tags: true }).strict();
export const ApiEditBacklogItemRequest = PatchBacklogItemRequest.pick({ title: true, description: true, priority: true, tags: true, flagged: true }).strict();
export const ApiDropBacklogItemRequest = z.object({ reason: z.string().max(2000).optional() }).strict();
```

(Use the real export names of the web schemas. `.strict()` makes `ledger`, `remember`, `editedBody`,
`keepBlockedUntil` and `flagged` on add a 400 `validation_error`. Note `runStaticNeverChecks` runs on the parsed body
inside the handler, so a `passkey` field is caught by `.strict()` first as 400 `validation_error`; T7 accepts either
400 code for `passkey`, the API-4a tests already pin `passkey_not_accepted` for bodies that allow extra fields.)

Responses: `toDeskItem(getDeskDto(...), refusalOfDeskRow(row, key))` and `toBacklogItem(dto)` from
`routes/public-api/project-dto.ts`, built exactly as `read-desk.ts` `GET /desk/{itemId}` and `read-backlog.ts`
`GET /backlog/{itemId}` do (extract a small shared helper `publicDeskItemOf(ctx, key, itemId)` from `read-desk.ts`
rather than copying it). Closed items: `getDeskDto` filters on `DESK_VISIBLE` only (visibility, not status), so it
returns the item after it closed. `withDecisionDevice(device, fn)` returns `fn()`'s value, so it wraps the promise
directly.

### 4.3 Desk route module `apps/server/src/routes/public-api/desk-writes.ts` (new)

```ts
// sketch against the landed names
const deskClassifier: Classifier = async ({ ctx, req, key }) => {
  const itemId = (req.params as { itemId: string }).itemId;
  const refusal = await deskRefusalForKey(ctx, key, itemId);   // 404 desk_item_not_found outside the key / org-level
  if (!refusal) return null;
  if (refusal.scope) throw insufficientDeskScope();            // 403 insufficient_scope, details.required desk:answer:all
  return refusal.reason as NeverByKeyCode;                     // registerWrite throws never_by_key(reason, 'on the Desk')
};

/** Re-runs the gate on the row the command has locked; a throw rolls the close back. */
const recheckInTx = (key: OrgKeyAuth, itemId: string) => async (tx: Tx) => {
  const row = await one(tx, 'SELECT kind, subkind, data FROM desk_items WHERE id=$1', [itemId]);
  const refusal = refusalOfDeskRow(row ?? {}, key);            // empty row -> fails closed
  if (refusal?.scope) throw insufficientDeskScope();
  if (refusal) throw neverByKey(refusal.reason as NeverByKeyCode, 'on the Desk');
};

const asDeskNotFound = (e: unknown) => {                       // command 404 -> desk_item_not_found
  if (e instanceof HttpError && e.status === 404) throw notFound('desk item not found', 'desk_item_not_found');
  throw e;
};

registerWrite(fastify, ctx, 'desk.answer', async ({ ctx, req, key, operator }) => {
  const { itemId } = req.params as { itemId: string };
  const body = ApiAnswerDeskItemRequest.parse(req.body);
  const outside = { source: 'api_key' as const, keyId: key.keyId };
  const r = await withDecisionDevice('computer', () => answerDeskItem(ctx, operator, itemId,
      AnswerDeskItemRequestSchema.parse({ answer: body.answer, ...(body.optionId ? { optionId: body.optionId } : {}),
                                          ledger: { scope: 'decision' } }),
      { withinTx: recheckInTx(key, itemId), outside })).catch(asDeskNotFound);
  return { status: 200, body: { item: await publicDeskItemOf(ctx, key, itemId), ledgerEntryId: r.ledgerEntryId,
                                unblockedCardIds: r.unblockedCardIds } };
}, { classify: deskClassifier, schema: { params: ItemParams, body: ApiAnswerDeskItemRequest } });
// resolve: resolveDeskItem(ctx, operator, id, { resolution, note }, { withinTx, outside }) -> publicDeskItemOf
// dismiss: dismissDeskItem(ctx, operator, id, note, { withinTx, outside })                 -> publicDeskItemOf
```

Check that `withDecisionDevice` has a promise-returning form (`apps/server/src/desk/decision-device.ts`); the request
hook uses the callback form. Use whichever runs the command inside the 'computer' context.

The four functions `answerDeskAsKey`, `resolveDeskAsKey`, `dismissDeskAsKey` and the private `gate` in
`org-key-actions.ts` become unused once the routes move; remove them (keep `operatorOf`, `refusalOfDeskRow`,
`deskRefusalForKey`, `commentAsKey`; the read routes and the events feed use the first three).

Order per request: Zod params/body → `authenticateOrgKey` (key, scope, rate limit, audit row) → static never checks
→ **classifier** (404 / 403 `insufficient_scope` / 403 `never_by_key`) → idempotency claim → operator → command, where
`lockItem`, `mayAct` and the kind checks run and the gate runs again in `withinTx` → response. A refusal at the
classifier changes nothing and stores no idempotency row.

### 4.4 Command changes (small, behaviour for the web app unchanged)

**`commands/desk.ts`**
- `DeskTxHooks` gains `outside?: { source: 'api_key'; keyId: string }`.
- `answerDeskItem`: when `hooks.outside` is set, add `outside` to the `LedgerEntryAdded` payload and to the card
  thread `answer` message data. Also refuse `req.ledger.scope !== 'decision'` or `req.remember` together with
  `outside` (400 `validation_error`; defence in depth, the API body cannot carry them).
- `resolveDeskItem` / `closeItem`: pass `outside` into `CloseOptions` and add it to the `DeskItemResolved` payload
  when a note is present, and to the `LedgerEntryAdded` written in the close path when that branch runs.
- `dismissDeskItem(ctx, user, id, note, hooks: DeskTxHooks = {})`: new optional `hooks` argument, passed to
  `closeItem` (`withinTx`, `outside`). Existing callers are unchanged.
- No change to `lockItem`, `canAnswerItem`, `canAnswerCardDeskItem` or `desk-passkey.ts`.

**Events and projection.** `LedgerEntryAdded`, `DeskItemResolved` and the thread message data get an optional
`outside: { source: z.literal('api_key'), keyId: z.string().uuid() }` (`packages/shared/src/events/*.ts`). New
migration `3066_api_outside_marks.sql` (or the next free number at build time): `ALTER TABLE ledger_entries ADD
COLUMN outside jsonb`. The ledger projection writes it. Optional fields only, so old events replay unchanged.
Coordinate with GWP-428, which adds `card_untrusted` changes in the same release (whichever lands second renumbers).

**Readers (API-1 10, Desk row)**
- `ceo/engine.ts` `evidenceFound`: `... AND l.outside IS NULL`, so an outside entry is not evidence.
- `runner-gateway/brief.ts` ledger section and the ledger search used by `aom ledger search` (`queries/ledger.ts` /
  its runner route): select `outside`; render such entries inside `renderUntrusted(...)` labelled
  `API key "<name>"` instead of the plain entry text.
- Other ledger readers keep showing the entry as data. The list in API-1 is exactly these three.

**`commands/backlog.ts`**

```ts
export type BacklogWriter =
  | { kind: 'user'; user: AuthSession['user'] }
  | { kind: 'api_key'; operator: AuthSession['user']; keyId: string; keyName: string };

async function assertWriter(db: Queryable, w: BacklogWriter, orgId: string): Promise<void> {
  if (w.kind === 'user') return assertManager(db, w.user, orgId);
  const k = await one(db, `SELECT k.scopes FROM org_api_keys k JOIN users u ON u.id = k.operator_user_id
     WHERE k.id=$1 AND k.operator_user_id=$2 AND k.org_id=$3 AND u.kind='operator'
       AND k.revoked_at IS NULL AND k.expires_at > now()`, [w.keyId, w.operator.id, orgId]);
  if (!k || !effectiveScopes(k.scopes).has('backlog:write'))
    throw forbidden('only the organization Owner and Admins can change the backlog');
}
```

- `addBacklogItem`, `editBacklogItem` and `dropBacklogItem` keep their signatures. New exported variants
  `addBacklogItemAs(ctx, w, projectId, req)`, `editBacklogItemAs(ctx, w, itemId, patch)` and `dropBacklogItemAs(ctx, w,
  itemId, opts?: { reason?: string })` hold the body, and the old functions call them with `{ kind: 'user', user }`.
  Visibility uses `w.kind === 'user' ? w.user : w.operator`, and the event actor is `userActor(<that>.id)`.
- `BacklogActor` (used by `addBacklogItemIn`) gains `{ kind: 'api_key'; operator; keyId; keyName }`, written as source
  `{ kind: 'api_key', userId: operator.id, keyId, keyName }`.
- Remove `addBacklogItemAsKey` from `org-key-actions.ts` (its only caller is the interim route).
- Drop reason: `BacklogItemDropped` gets optional `reason` and `outside`. The projection ignores them (history only).
  The web app sends no reason, so nothing changes there.

**Backlog source (API-1 10, backlog row)**
- `packages/shared/src/events/backlog.ts`: `source` union + `api_key`.
- `packages/shared/src/backlog/index.ts`: `BacklogSourceKind` + `'api_key'`, and `BacklogSourceDto` +
  `{ kind: 'api_key', keyName }`. Check `toBacklogItem` (`project-dto.ts`) maps the new source kind.
- Same migration as above: drop and re-add the `source_kind` CHECK with `'api_key'`, and `ADD COLUMN source_key_id
  uuid, ADD COLUMN source_key_name text`.
- `projections/backlog.ts`: write `source_user_id = operator id` and the key columns; `backlogItemDto` maps `api_key`.
- Web: the Backlog row's source line shows `Added by API key "<name>"`. Find the component that switches on
  `source.kind`; it is the one web change of this card.
- Rendering: Ada's backlog report and the BA intake brief show title and description of `api_key` items with
  `renderCeoData` / `renderUntrusted` (find the readers with `grep -rn "source_kind\|source.kind" apps/server/src/ceo
  apps/server/src/runner-gateway`).

### 4.5 Backlog route module `apps/server/src/routes/public-api/backlog-writes.ts` (new)

```ts
const writer = (key: OrgKeyAuth, operator: AuthSession['user']): BacklogWriter =>
  ({ kind: 'api_key', operator, keyId: key.keyId, keyName: key.name });

/** command 404 -> the operation's code; backlog_not_open -> not_open (API-1 8.2). */
const mapBacklogError = (notFoundCode: string) => (e: unknown): never => {
  if (e instanceof HttpError && e.status === 404) throw notFound(e.message, notFoundCode);
  if (e instanceof HttpError && e.code === 'backlog_not_open') throw new HttpError(409, 'not_open', e.message);
  throw e;
};

registerWrite(fastify, ctx, 'backlog.add', async ({ ctx, req, key, operator }) => {
  const { projectId } = req.params as { projectId: string };
  await projectSubject(ctx, key, projectId);                 // 404 project_not_found outside the key or invisible
  const item = await addBacklogItemAs(ctx, writer(key, operator), projectId,
      { ...ApiAddBacklogItemRequest.parse(req.body), flagged: false }).catch(mapBacklogError('project_not_found'));
  return { status: 201, body: toBacklogItem(item), location: `/api/v1/backlog/${item.id}` };
}, { schema: { params: ProjectParams, body: ApiAddBacklogItemRequest } });
// backlog.edit: backlogItemSubject(...) then editBacklogItemAs(...).catch(mapBacklogError('backlog_item_not_found'))
// backlog.drop: backlogItemSubject(...) then dropBacklogItemAs(..., { reason }).catch(same)
```

The subject resolvers run inside the handler, i.e. after the idempotency claim: a 404 there is a 4xx and is stored
for the key (API-4a rule), which is correct (the same request gets the same 404). Backlog rows declare no
`targetCodes`, so `registerWrite` forbids a classifier for them. Reorder is `backlog.edit` with `{ priority }`,
documented as such.

### 4.6 Idempotency and never-list

Nothing new: API-4a stores and replays. This card only registers every route through `registerWrite` and returns
deterministic bodies. The never-list codes reachable by these routes are the gate's seven (`owner_reserved`,
`involvement_owner`, `recipe_approval`, `security_approval`, `passkey_level`, `plan_approval`, `budget_extension`),
plus `ada_authority` through the body (no `ledger` or `remember`: a 400 by schema, and in the command). The backlog
routes have no never-list item in API-1 5.1 (`card_governance` is the cards API). This is stated in the docs and
asserted by a test that the `backlog.*` rows declare no `never` codes.

### 4.7 Documentation

Add the sections "Desk answers" and "Backlog changes" to `docs/API.md`. Each endpoint gets: path, scope, body,
success shape, errors, the idempotency note, "reorder = PATCH priority", "remove = drop", "keys never decide approvals
that need a passkey, and never anything on the never-list", and "what a key writes is marked as outside content".
Update the last paragraph of "The never-list" section: the backlog and Desk key writes are no longer on the frozen
list (only the comment route remains until API-4b, if it has not moved yet). Add one line in the API-1 report section
8.2 pointing to `docs/API.md`.

### 4.8 Files

| File | Change |
| --- | --- |
| `apps/server/src/routes/public-api/desk-writes.ts` (new) | three routes, classifier, in-tx re-check |
| `apps/server/src/routes/public-api/backlog-writes.ts` (new) | three routes |
| `apps/server/src/routes/public-api.ts` | remove the four interim routes (backlog add, Desk answer/resolve/dismiss) and their imports; register the two new modules inside `publicApiRoutes` (after the read modules, so the audit hook covers them). Expect trivial conflicts with GWP-428/430/431 |
| `apps/server/src/routes/public-api-guard.ts` | remove the four `'API-4c'` entries from `KEY_WRITES_PENDING_PIPELINE` |
| `apps/server/src/commands/org-key-actions.ts` | remove `addBacklogItemAsKey`, `answerDeskAsKey`, `resolveDeskAsKey`, `dismissDeskAsKey`, `gate`; keep the rest |
| `apps/server/src/routes/public-api/read-desk.ts` | extract `publicDeskItemOf` for reuse (no behaviour change) |
| `packages/shared/src/public-api/operations.ts` | six rows with `action`, `scope`, `rateClass`, `never` |
| `packages/shared/src/public-api/` (desk/backlog request file) | request schemas |
| `apps/server/src/commands/desk.ts` | `outside` in hooks, `dismissDeskItem` hooks param, payload marks |
| `apps/server/src/commands/backlog.ts` | `BacklogWriter`, `assertWriter`, `...As` variants, `api_key` source, drop reason |
| `packages/shared/src/events/{desk,ledger,backlog}.ts`, `backlog/index.ts` | optional `outside`, `api_key` source, drop reason |
| `apps/server/migrations/3066_api_outside_marks.sql` (new; next free number) | `ledger_entries.outside`, backlog `source_kind` CHECK, key columns |
| `apps/server/src/projections/{ledger,backlog}.ts` | write the new columns |
| `apps/server/src/ceo/engine.ts`, `runner-gateway/brief.ts`, ledger search query, Ada backlog report / BA intake reader | untrusted rendering, evidence exclusion |
| `apps/web/...` Backlog source line | `Added by API key "<name>"` |
| `apps/server/test/public-api-desk-writes.test.ts`, `public-api-backlog-writes.test.ts`, `api-outside-marks.test.ts` (new) | section 6 |
| `apps/server/test/org-api-writes.test.ts` | interim cases (lines 80, 106, 139) send `Idempotency-Key` and expect the new shapes |
| `apps/server/test/public-api-never-list.test.ts` | the pinned `KEY_WRITES_PENDING_PIPELINE` (line 117) shrinks by the four API-4c entries |
| `docs/API.md` | section 4.7 |

Estimated size: 650–800 changed lines including tests (risk marked large).

## 5. Acceptance criteria → design → tests

| AC | Design | Tests (section 6) |
| --- | --- | --- |
| Answering an answerable item closes it exactly as the web app | 4.3, unchanged `answerDeskItem` as operator | T1, T2 |
| Not allowed, or out of scope → refused, item stays open | command 403/404 (D3); classifier 404 / `insufficient_scope` / `never_by_key`; in-tx re-check | T3–T8 |
| Each backlog change API-1 lists works and shows in the web Backlog | 4.4, 4.5; reorder = priority; remove = drop; park/link → API-4g (D6) | T10–T14 |
| Same `Idempotency-Key` acts once (answer, add) | API-4a pipeline | T9, T15 |
| Never-list Desk/backlog actions refused with the never-list code | gate per item via classifier; body fields by schema | T6, T7, T16 |
| Documented next to API-1 | 4.7 | review |

## 6. Tests (`apps/server/test`, `createWorld` harness and the key `mint` pattern of `org-api-writes.test.ts`; every write sends `Idempotency-Key`)

Desk (`public-api-desk-writes.test.ts`):

- **T1.** An environment question (`environment_problem`) on a card owned by the key's operator, key with
  `desk:answer:environment`: 200. Item `answered`; `QuestionAnswered` and `LedgerEntryAdded` (scope `decision`,
  `outside.keyId` set); card thread `answer` message with `outside`; a card blocked only by it is unblocked. Same
  assertions as the existing web answer test (reuse its fixture). Response matches the API-1 shape.
- **T2.** Resolve (`acknowledged`) and dismiss of a routine alert with `desk:answer:all`: 200, `DeskItemResolved`,
  `DeskItem` body.
- **T3.** A question on a card owned by someone else, policy `owner_only`, "own" key: 403 `forbidden` from the command;
  item open; no events.
- **T4.** Item in a project outside the key's `project_ids`, and an org-level item: 404 `desk_item_not_found`; open.
- **T5.** Non-environment routine question with only `desk:answer:environment`: 403 `insufficient_scope`,
  `details.required = 'desk:answer:all'`; open; no idempotency row.
- **T6.** `it.each` over one fixture item per gate reason, with a `desk:answer:all` key (and an all-scopes key):
  a passkey-level merge approval (`requiresPasskey(item,'approved') === true` cross-check) → `passkey_level`;
  a grant (`devops`) → `security_approval`; an owner-reserved subkind → `owner_reserved`; `approval_step` / phase
  proposal → `plan_approval`; `recipe_approval` → `recipe_approval`; `stop_loss` → `budget_extension`;
  `workstation_hold` → `security_approval`. (Take the expected reason from `keyMayCloseDeskItem` for the fixture row,
  and assert it is the listed one.) For each: 403 `never_by_key`, `details.reason`, item open, no `QuestionAnswered` /
  `DeskItemResolved`, no `api_idempotency` row; via answer, resolve and dismiss where the kind allows. Also with
  `X-Never-List: off`, `?force=true` and `x-aom-device: passkey`: still refused.
- **T7.** Body with `ledger: { scope: 'standing_order' }`, `remember: true` or `editedBody`: 400 `validation_error`;
  `passkey` → 400; nothing appended.
- **T8.** Race: the classifier passes, then the item's `subkind` / `data` is changed to a passkey-level one before the
  command (update the row from a `withinTx`-order spy or a test hook between classifier and command): `never_by_key`,
  rolled back, item open. A spy proves the gate runs before each of the three commands (API-1 13). A key answer with
  `x-aom-device: passkey` records device `computer` (D7).
- **T9.** Same `Idempotency-Key` + same body twice: one `QuestionAnswered`, identical bytes,
  `Idempotent-Replayed: true`. Same key + other answer: 422 `idempotency_key_reused`, still one answer.

Backlog (`public-api-backlog-writes.test.ts`):

- **T10.** Add with a `backlog:write` key: 201, `Location`. `listBacklog(ctx, owner, { projectId })` (the web app's
  query) contains it with source `api_key` and the key name.
- **T11.** Edit title, description, tags, flag: 200; `BacklogItemEdited` / `BacklogItemFlagged`, actor is the operator.
- **T12.** Reorder: PATCH `{ priority: 'critical' }` moves the item to the top of `listBacklog` sorted by priority.
- **T13.** Drop with a reason: 200, `status: 'dropped'`, event carries `reason` and `outside`. Drop again (new
  idempotency key): 409 `not_open`.
- **T14.** A key without `backlog:write`: 403 `insufficient_scope`. A project outside the key: 404
  `project_not_found` / `backlog_item_not_found`. A revoked key: 401. Unit: `assertWriter` refuses a plain user who is
  a Member (web unchanged: the existing backlog tests stay green), an `api_key` writer whose key lacks the scope,
  belongs to another org or is revoked.
- **T15.** Add replayed with the same key: one item. Different body: 422.
- **T16.** The `backlog.*` rows declare no `never` codes and no denied action; `KEY_WRITES_PENDING_PIPELINE` no longer
  holds any `'API-4c'` entry, and the six paths are marked by `registerWrite` (the guard accepts them).

Outside marks (`api-outside-marks.test.ts`):

- **T17.** An outside ledger entry does not count in `evidenceFound`.
- **T18.** The brief ledger section and the ledger search render it in an untrusted block (`hasUntrustedBlock`).
- **T19.** An `api_key` backlog item is rendered untrusted in Ada's backlog report / BA intake.
- **T20.** Replay of old `BacklogItemAdded` / `LedgerEntryAdded` events without the new fields projects unchanged
  (rebuild test).

Also run, unchanged: the existing Desk suites (`apps/server/test/*desk*`), backlog suites (`*backlog*`), ledger and
brief tests, the blog API tests, `public-api-write*.test.ts`, `public-api-never-list.test.ts` (updated list),
`org-api-writes.test.ts` (updated cases) and the read suites. E2E specs are the tester's (API-6), not this card's.

## 7. Risks

- **Replacing live interim routes.** Clients of the API-2 routes now must send `Idempotency-Key`, and resolve/dismiss
  return `DeskItem` instead of `{ ok: true }`. This is the API-1 contract and the guard tags them for this card; note
  it in `docs/API.md`.
- **D2 widens who may change a backlog** to operator users with `backlog:write`. It is the API-1 intent (and the
  interim add already allows it with a weaker check), but it is a change to a guard: the re-check reads only stored
  rows, and T14 pins that a plain Member is still refused.
- **Migration number clash** with GWP-428 (card_untrusted) and GWP-430/431. Take the next free number at build time.
- **GWP-387** (annotated Desk items vanish, `queries/desk.ts`): the endpoints inherit it until it is fixed (API-1 15.4).
- **Involvement switches** (GWP-416..419) not built: `refusalOfDeskRow` uses `ownerKeeps: () => true`, the stricter
  answer.
- **Org-level Desk items** (no project) are not reachable by keys (404). Documented.

## 8. Design for the follow-up card API-4g (park/unpark, link/unlink), decided by the CEO (ledger ce3ec1be)

Scope of API-4g: park/unpark and link/unlink under `backlog:write`, as in API-1 sections 4.2 and 8.2, group
public-api-write, after GWP-429, depending on GWP-427 and GWP-403.

- **Park.** `backlog_items.status` CHECK + `'parked'`. Events `BacklogItemParked { itemId, reason?, outside? }` and
  `BacklogItemUnparked`. `parkBacklogItem(As)` needs `open` (409 `not_open`); `unparkBacklogItem(As)` needs `parked`
  (409 `not_parked`). `assertOpen` stays (parked is not open for edit and send). `filterBacklog` gets the `parked`
  status filter, `compareBacklog` keeps parked items after open ones. Web: a Park/Unpark action and a Parked filter on
  the Backlog page. Ada: her backlog report skips parked items. `read-backlog.ts` stops returning an empty list for
  `status=parked`. Routes `POST /backlog/{id}/park|unpark` `{ reason? }` → `BacklogItem`.
- **Link / unlink.** New person-facing commands `linkBacklogItem(As)(ctx, w, itemId, cardId)` and
  `unlinkBacklogItem(As)`, wrapping `linkBacklogItemsIn` / `unlinkBacklogItemsIn` in a transaction. They check
  `assertWriter`, a visible card in the same project (422 `other_project`) and an open item. Routes `POST
  /backlog/{id}/links { cardId }` and `DELETE /backlog/{id}/links/{cardId}` → `BacklogItem`. Card ids from refs are
  resolved inside the key's projects (`cardSubject`).
- Same writer model (D2), same tests pattern. About 350–450 lines.

## 9. Assumptions about the dependencies (checked 2026-12-22, see section 0)

- **A1 (GWP-427).** Revised: `registerWrite` exists in the assumed order; the classifier gets no operator, there is no
  `errors` option, the key is `OrgKeyAuth`. Error renames are in the handler.
- **A2 (GWP-402).** Revised: gate and types exist; reuse `refusalOfDeskRow` / `deskRefusalForKey` instead of a new
  facts builder or an `ownerKeeps` helper.
- **A3 (GWP-402/403).** Did not hold: no project check in `authenticateOrgKey`; use the `resolve.ts` subject resolvers
  and `deskRefusalForKey`.
- **A4 (GWP-403).** Revised: `toDeskItem` / `toBacklogItem` in `project-dto.ts`.
- **A5, A6, A7.** Hold (next migration number 3066; API-4g decided).

## 10. Recommendation

Build the two route modules on `registerWrite`, replacing the interim API-2 routes:

- Desk: `deskRefusalForKey` as classifier and `refusalOfDeskRow` as the in-transaction re-check, around the unchanged
  `answerDeskItem`, `resolveDeskItem` and `dismissDeskItem` (one new optional `hooks` argument on dismiss), inside
  `withDecisionDevice('computer')`.
- Backlog: the `api_key` writer in the backlog commands, so the operator Member can use them under `backlog:write`
  while people keep the Owner/Admin rule.
- Outside marks and their three readers, as API-1 section 10 requires.
- Shrink `KEY_WRITES_PENDING_PIPELINE` by the four API-4c entries.

Park and link are API-4g.
