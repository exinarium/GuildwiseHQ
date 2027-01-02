# GWP-403 API-3: read endpoints under /api/v1 (design)

Status: design, written on 2026-12-20 against the **API-1 design** (GWP-401,
`docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md`). Revised on 2026-12-21 after
API-2 (GWP-402) landed on the working branch (merge `caa335e61`). The revision changes only what the landed code
made wrong: see section 0. API-1 is the contract: where this design and API-1 disagree, API-1 wins.

The section numbers "API-1 §x" below refer to that document.

## 0. Revision of 2026-12-21: assumptions checked against the landed API-2 code

| # | Assumption | Result | What the landed code has |
|---|---|---|---|
| 1 | `authenticateOrgKey` returns `{ key, operator: SessionUser }` and takes the subject's project | **Does not hold** | `authenticateOrgKey(ctx, req, reply, op: { operation, scope, rateClass })` in `apps/server/src/commands/org-keys.ts` returns a flat `OrgKeyAuth = { keyId, orgId, name, prefix, scopes, effectiveScopes, projectIds, cardAccess, operatorUserId, expiresAt }`. No operator `SessionUser`, no subject callback. The 404 check is the separate `assertKeyProject(key, projectId, code)` (same file), run by the handler after authentication. The operator `SessionUser` comes from `operatorOf(ctx, key)` in `commands/org-key-actions.ts`. |
| 2 | Operator is an org Member with `project_members` for exactly `key.projectIds` | Holds | `projections/api-keys.ts`: `org_members.role = 'member'`; `project_members` rows `direct = true, org_grant = false`, role `owner` (cardAccess `all`) or `manager` (`own`), one per key project; all removed on revoke. |
| 3 | `PUBLIC_API_OPERATIONS`, `publicApiRoutes`, `API_SCOPES` exist | **Partly** | `API_SCOPES` (7 read scopes + `ada:chat`, with `effectiveScopes`) holds. `publicApiRoutes` exists, but as **one file** `apps/server/src/routes/public-api.ts` (with `orgApiKeyRoutes`), not a directory; it carries an `onSend` hook that fills in the audit row's status. `PUBLIC_API_OPERATIONS` / `operations.ts` **does not exist**: each route passes an inline `{ operation, scope, rateClass }`. |
| 4 | `keysetPage`, cursor codec `{v:1, sort, q}`, shared list query schema that rejects limit > 200 | **Does not hold** | `packages/shared/src/public-api/cursor.ts` has only `PAGE_DEFAULT_LIMIT = 50`, `PAGE_MAX_LIMIT = 200`, `encodeCursor(position[])` / `decodeCursor(cursor)` (base64url JSON array of 1 to 4 strings/numbers, `null` when unreadable) and `pageLimit(raw)`, which **clamps**: above 200 gives 200, missing/invalid/<1 gives 50. No `keysetPage`, no filter hash, no shared query schema. |
| 5 | `keyMayCloseDeskItem`, `involvementKindOfDesk` in `public-api/never.ts` | Holds | Both exported. The server also has `deskRefusalForKey(ctx, key, itemId)` (`commands/org-key-actions.ts`), which builds the facts from the row (`ownerKeeps: () => true` until involvement levels exist). |
| 6 | API-1 error codes and `{ error: { code, message, details? } }` unchanged | Holds | `errors.ts` `HttpError`, `app.ts` error handler; `invalid_key`, `wrong_key_kind`, `key_revoked`, `key_expired`, `ip_not_allowed`, `org_not_active`, `insufficient_scope` (`details.required`), `rate_limited`. `notFound(message, code)`: message first. |
| 7 | API-4 creates the key's Ada thread; API-3 finds it with `findKeyAdaThread` | Holds (nothing landed contradicts it) | API-4 has not landed; no key Ada thread exists. API-3 defines `findKeyAdaThread(db, orgId, operatorUserId)` and returns an empty page while it finds none. |

Consequences, carried into the sections below (marked "rev."):

- **Auth (1):** every handler calls `authenticateOrgKey(ctx, req, reply, opOf('<id>'))`, then a `resolve.ts`
  resolver that uses `assertKeyProject` for the 404. Web queries that take a user id get `key.operatorUserId`; the
  ones that take a `SessionUser` (`cardDiff`, `listBacklog`, `environmentsStatus`, ...) get `await operatorOf(ctx, key)`.
- **Router (3):** the read modules are plugins registered **from inside** `publicApiRoutes` in
  `routes/public-api.ts` (`await fastify.register(readCardRoutes(ctx))`), so the `onSend` audit hook covers them.
  They must not be registered in `app.ts` directly (the audit row would keep status 0).
- **Operations table (3):** API-3 creates `packages/shared/src/public-api/operations.ts` (API-1 D8) with one row per
  `/api/v1` route that exists after API-3: the read rows, plus rows for the routes API-2 already registered (`me`,
  `card.comment`, `backlog.add`, `desk.answer`, `desk.resolve`, `desk.dismiss`) as data only, with the same operation
  ids those routes use today. API-3 does not change those write handlers. A row is
  `{ operation, method, path, scope, rateClass }`, so it is structurally an `OrgOperation` and can be passed to
  `authenticateOrgKey` as it is.
- **Paging (4):** limit follows the landed `pageLimit` (clamp, not reject). The cursor uses the landed
  `encodeCursor`/`decodeCursor` with the position `[...sortValues, id, q]`, where `q` is the first 16 hex of the
  sha256 of the normalised filters (API-1 §7.2's filter rule). API-3 adds the small paging helper itself (6.1).

## 1. Question

What does API-3 build so that every **read** operation of API-1 §8.1 (all rows except `GET /me`, which API-2 owns)
works? The constraints:

- keys are authenticated, scoped and rate-limited by API-2;
- a key reaches only its own projects (404 otherwise);
- lists are cursor-paged, with bounded payloads;
- the existing web queries are reused, not copied;
- no state changes.

## 2. What API-1 fixes

| Point | API-1 decision | Consequence for API-3 |
|---|---|---|
| Principal | A key acts through an **operator user** (`users.kind = 'operator'`), an org **Member** with `project_members` rows for the key's `project_ids` (§2, §3.3) | Every web query is called **unchanged with the operator's id** (`key.operatorUserId`) or its `SessionUser` (`operatorOf`). |
| Router | `publicApiRoutes(ctx)`, registered next to `blogApiRoutes`. Cookies are never read (§2) | rev.: API-3 adds read plugins registered from inside `publicApiRoutes` (`routes/public-api.ts`). |
| Operation table | `PUBLIC_API_OPERATIONS` in `packages/shared/src/public-api/operations.ts` (D8) | rev.: API-2 did not create it; API-3 does (section 0). A unit test compares the registered `/api/v1` routes with the table. |
| Auth steps | `authenticateOrgKey`: 401 `invalid_key`/`wrong_key_kind`/`key_revoked`/`key_expired`; 403 `ip_not_allowed`/`org_not_active`/`insufficient_scope`; then 429; then the audit row (§3.4); project outside `project_ids` → 404 | rev.: the 404 is the handler's job right after authentication (`resolve.ts` + `assertKeyProject`). |
| Read scopes | `projects:read`, `board:read`, `desk:read`, `backlog:read`, `ci:read`, `deploy:read`, `ada:read`; `ada:chat` for `GET /ada/messages` (§4.1, §4.2) | Used as given (`API_SCOPES`). |
| Paths and shapes | §8.1 table | Used as given (section 5). |
| Envelope | List: `{ data: [...], nextCursor: string \| null }`. Single resource: the object itself | No `page` object, no `total`. |
| Paging | `?limit=` default 50, max 200; `?cursor=` opaque base64url; keyset on `(sort, id)`; wrong filters or unreadable cursor → 400 `invalid_cursor`; listed queries gain optional `{ after, limit }` (§7.2) | Section 6 (rev.: landed codec and clamp). |
| Board | Columns with at most 50 cards each; a fuller column carries `nextCursor`, continued with `GET /projects/{id}/cards?stage=<column>&cursor=` (§7.2) | Board columns and the card list use the **same** sort and filter hash, so the cursor continues correctly. |
| Errors | `{ error: { code, message, details? } }` (§7.4) | Same body as the web app. |
| Rate limits | `read` class: 120/min per key (§7.1) | Handled by API-2; the table row says `rateClass: 'read'`. |
| Public DTOs | Projections of today's DTOs, **only the listed fields** (§8 intro) | Explicit zod schemas, with the serializer stripping everything else. |

Where the card's text and API-1 differ, this design follows API-1 (as the card's constraints say):

- **PR links:** a `pullRequestUrl` field on `Card` (API-1 `Card` shape), not a separate sub-resource.
- **Diffs:** one `GET /cards/{card}/diff` (the card has one stored diff, see 3), not a list.
- **Ada's report:** `GET /ada/report?date=` gives the latest report or an earlier one. `GET /ada/decided-for-you` is
  added by API-1.
- **Shared types:** they live in `packages/shared/src/public-api/` (API-1), not `api/v1`.
- **Desk filter:** `status=open|closed` (API-1), not the web Desk's tab values.

## 3. Findings in the code (working branch)

| Area | Existing read path | Notes for API-3 |
|---|---|---|
| Key auth (rev.) | `commands/org-keys.ts` `authenticateOrgKey`, `assertKeyProject`, `OrgKeyAuth`, `OrgOperation`; `commands/org-key-actions.ts` `operatorOf`, `deskRefusalForKey` | The write routes in `routes/public-api.ts` show the pattern: authenticate, then `loadVisibleCard` with the operator, then `assertKeyProject(key, card.project_id, 'card_not_found')`. |
| Visibility | `authz/scope.ts` `loadVisibleProject`, `loadVisibleCard` (id or ref, `ambiguous_ref`), `visibleProjectIds`; `queries/desk.ts` `DESK_VISIBLE` | All take a `userId`. With the operator they give exactly the key's view. `DESK_VISIBLE` shows **org-level** items (`project_id IS NULL`) only to org Owner/Admin or the addressee, so a key never sees them. |
| Projects | `queries/misc.ts` `listProjects(ctx, userId, …)`, `getProjectDetail`; handler of `GET /api/projects/:id` (`routes/projects.ts`) | Not paged. An org has few projects, so paging in memory is fine. |
| Board | `queries/cards.ts` `getBoard(ctx, userId, projectId, phaseId?)` → `BoardResponse` (`api/board.ts`) | `routes/board.ts` is the **Boardroom**, not the kanban board. Board cards carry viewer fields (`waitingOnYou`, `budget.canEdit`, `spend`); the projection drops them. |
| Card | `getCardDetail(ctx, userId, idOrRef)` | Returns the card plus an **unbounded** thread, handoffs, transitions and activity. API-3 uses only the card part. |
| Card search / archive | `searchCards`, `getArchive` (page/pageSize, max 100) | `searchCards` gains `{ after, limit }`. |
| Thread | `queries/threads.ts` `threadMessages(db, userId, threadId, { before, beforeId, limit })`. The card thread id is the card id | Pages **backwards** today. It gains an `after` option (forward keyset). Existing callers unchanged. |
| Diff | `commands/approval.ts` `cardDiff(db, user, idOrRef)` reads `card_diffs` (`sha`, `base`, `body` = unified patch text, `bytes`, `truncated`, `files`, `created_at`). 404 `no_diff` when no row exists | The body was already capped when stored (`truncated`). API-3 parses it into per-file entries. |
| Desk | `listDesk(db, userId, orgId, query, opts)`; `listDeskHistory(db, userId, orgId, { cursor, limit, projectId })`; `getDeskDto(db, userId, id)` | `listDesk` gains `{ after, limit }`. `my_snoozed_until` is personal to the operator; not exposed. |
| Backlog | `commands/backlog.ts` `listBacklog(ctx, user, { projectId }, filter)`, `getBacklogItem`, `linkedCardsOf`; `backlogItemDto` (rev.: `source.operatorName` when a key added the item) | Statuses today: `open`, `done`, `dropped`. `parked` arrives with API-4. |
| CI | `delivery/ci-runs.ts` `listCiRuns(db, projectId, repoId, limit≤50)`, `ORDER BY requested_at DESC` (**no tie-breaker**); `latestCiRunsByPath`, `latestCiResult`; handler of `GET /api/projects/:id/ci-checks` | `CiJobResult` holds `logTail` (masked), `failingStep.command`, and `secrets[{name, supplied}]` (names only). |
| Deploy | `delivery/environments.ts` `environmentsStatus(ctx, user, projectId)`; `delivery/runs.ts` `listDeployRuns(db, { orgId, projectId, limit })` + `delivery/queries.ts` `toRunDto` | The **web** run list is org Owner/Admin only. Per API-1 the `deploy:read` scope is the grant (risk 1). `DeployRunDto.logTail` is not exposed. |
| Ada's report | `ceo/report.ts` `postCeoReport` stores a Desk item `kind='alert'`, `subkind='ceo_report'`, **org-level** (`project_id NULL`), `title = "Daily report <localDate>"`, `body` = markdown, `data = { digest, fallback, backlogSuggestions?, ceo: { actions[…], repeats, orderTurns, scores, totals } }` | Owner/Admin only on the web. **Org-wide**. |
| Decided for you | `queries/ceo.ts` `listActions` (`CeoActionsQuerySchema`, limit ≤ 200, `before`) | Org-wide, Owner/Admin on the web. Gains `{ after, limit }`. |
| PR link | The PR URL recorded on the card, as `getCardDetail` reads it | The builder reads the same field, nothing else. |

## 4. Design

### 4.1 Files (rev.)

```
packages/shared/src/public-api/
  read.ts            zod schemas + types for every read DTO (section 5) and listOf(schema) -> { data, nextCursor }
  operations.ts      NEW (API-2 did not ship it): PUBLIC_API_OPERATIONS rows { operation, method, path, scope, rateClass }
                     for every /api/v1 route (the read rows + the 6 landed API-2 rows as data) and opOf(id)
  index.ts           export * from './read.ts', './operations.ts'
apps/server/src/routes/public-api.ts   (API-2 file) publicApiRoutes registers the read plugins inside itself
apps/server/src/routes/public-api/
  read-projects.ts   GET /projects, /projects/{projectId}
  read-cards.ts      GET /projects/{projectId}/board, /projects/{projectId}/cards, /cards/{card}, /cards/{card}/thread,
                     /cards/{card}/handoffs, /cards/{card}/diff
  read-desk.ts       GET /desk, /desk/history, /desk/{itemId}
  read-backlog.ts    GET /projects/{projectId}/backlog, /backlog/{itemId}
  read-delivery.ts   GET /projects/{projectId}/ci, /ci/runs, /environments, /deploys
  read-ada.ts        GET /ada/report, /ada/decided-for-you, /ada/messages
  resolve.ts         subject resolvers -> project id, or 404 (4.3), built on assertKeyProject
  paging.ts          NEW: cursor position + filter hash on top of the landed encodeCursor/decodeCursor/pageLimit (6.1)
  project-dto.ts     web DTO -> public DTO projections (explicit picks) + bounds (section 6.3)
  unified-diff.ts    pure parser: unified patch text -> [{ path, additions, deletions, patch }]
query changes (optional { after, limit }, existing callers unchanged):
  queries/threads.ts threadMessages (forward page)   queries/cards.ts searchCards
  queries/desk.ts listDesk                            commands/backlog.ts listBacklog
  delivery/ci-runs.ts listCiRuns (+ id tie-breaker)   delivery/runs.ts listDeployRuns
  queries/ceo.ts listActions
small refactor (no behaviour change): commands/org-key-actions.ts deskRefusalForKey -> extract a pure
  deskKeyFacts(row) / refusalOf(row, key) so the Desk list computes keyMayAct per row without one query per item
apps/server/test/public-api-read-*.test.ts
```

A file `routes/public-api.ts` next to a folder `routes/public-api/` is fine (imports carry the `.ts` extension).
No migration. No change to `apps/web` or to the internal `/api` routes.

### 4.2 Handler shape (every read) (rev.)

```ts
// read-cards.ts
export function readCardRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    const app = typed(fastify);
    app.get('/api/v1/cards/:card', { schema: { params: CardParams, response: { 200: PublicCardSchema } } },
      async (req, reply) => {
        const key = await authenticateOrgKey(ctx, req, reply, opOf('cards.get'));    // API-2: 401/403/429 + audit
        const { cardId } = await cardSubject(ctx.pool, key, req.params.card);        // 404 card_not_found outside the key
        const detail = await getCardDetail(ctx, key.operatorUserId, cardId);         // the web query, unchanged
        return toPublicCard(detail.card);                                            // explicit projection
      });
  };
}
// routes/public-api.ts, inside publicApiRoutes, after the onSend hook:
//   await fastify.register(readCardRoutes(ctx)); ... (one per read module)
```

The rules:

1. Authenticate first, with the operation's row from `PUBLIC_API_OPERATIONS` (`opOf(id)`).
2. Resolve the subject through `resolve.ts`. A subject outside the key's `project_ids` or org gives **404** with the
   specific code (`project_not_found`, `card_not_found`, `desk_item_not_found`, `backlog_item_not_found`), never 403.
3. Load through the web function with `key.operatorUserId`, or `await operatorOf(ctx, key)` where the function takes a
   `SessionUser`.
4. Project through `project-dto.ts`, and declare the zod response schema so the serializer drops any field that is not
   listed.

### 4.3 Resolvers (`resolve.ts`)

```ts
export function projectSubject(key, projectId): string                          // assertKeyProject(key, projectId)
export async function cardSubject(db, key, idOrRef): Promise<{ cardId, projectId }>
  // uuid: SELECT id, project_id, org_id FROM cards WHERE id=$1
  // ref:  SELECT ... FROM cards WHERE ref=$1 AND project_id = ANY($2::uuid[])   -- resolved inside the key's projects only
  // then assertKeyProject(key, projectId, 'card_not_found')
export async function deskItemSubject(db, key, itemId)                          // project_id NULL (org-level) -> 404
export async function backlogItemSubject(db, key, itemId)
```

Each throws `notFound('<x> not found', '<x>_not_found')` (message first) when the row is missing, when
`org_id !== key.orgId`, or when `project_id` is not in `key.projectIds`. The web visibility function then runs too
(operator memberships), so two independent checks must both pass; a web 404/403 inside the key's projects is mapped to
the same specific 404 (as `commentAsKey` does).

### 4.4 Read-only guarantee

- Only `app.get(...)` in the read modules. Every operations-table row added for reads has `method: 'GET'`.
- No handler calls a command, appends an event, enqueues a runner command or calls `ctx.services.dispatcher`.
  `ciRunLog` (a live workstation fetch) is not used.
- The only writes a GET causes are API-2's: the `org_api_log` row (and its status update in `onSend`), the throttled
  `last_used_at`/`last_ip`, and the refusal/expiry audit events.
- The builder checks that `listDesk`, `getCardDetail`, `getBoard` and `environmentsStatus` write nothing (no read marks,
  no lazy inserts). If one does, the read-only part is factored out and the web keeps calling the original.

## 5. Endpoints (API-1 §8.1, all `GET`, under `/api/v1`)

"op." in the Reuses column = `key.operatorUserId`; "opUser" = `await operatorOf(ctx, key)` (rev.).

| Operation id | Path | Scope | Reuses | Response (`packages/shared/src/public-api/read.ts`) |
|---|---|---|---|---|
| `projects.list` | `/projects` | `projects:read` | `listProjects(ctx, op.)` ∩ `key.projectIds` | `list(ProjectSummary)`: `{ id, key, name, status, workingBranch, repos:[{id,name}] }` |
| `projects.get` | `/projects/{projectId}` | `projects:read` | handler logic of `GET /api/projects/:id` (`getProjectDetail`) | `ProjectSummary & { phases, board: { stages } }` |
| `board.get` | `/projects/{projectId}/board?phaseId=` | `board:read` | `getBoard(ctx, op., projectId, phaseId)` | `{ columns: [{ stage, label, cards: CardSummary[], nextCursor }] }` |
| `cards.list` | `/projects/{projectId}/cards?status&stage&q&cursor&limit` | `board:read` | `searchCards` + `{ after, limit }` (the board's row→DTO mapper) | `list(CardSummary)`: `{ id, ref, title, status, stage, priority, repoId, assignee, blocked, updatedAt }` |
| `cards.get` | `/cards/{card}` | `board:read` | `getCardDetail` (card part only) | `Card` (API-1 shape, including `pullRequestUrl`, `completionAction` read-only, `outsideContent`) |
| `cards.thread` | `/cards/{card}/thread?kind&cursor&limit` | `board:read` | `threadMessages(…, { after, limit, kind })` | `list(ThreadMessage)`: `{ id, kind, authorKind, authorName, body, createdAt, outside, truncated? }` |
| `cards.handoffs` | `/cards/{card}/handoffs?cursor&limit` | `board:read` | the same thread query with `kind = 'handoff'` | `list(Handoff)`: `{ id, stage, outcome, by, note, createdAt, truncated? }` |
| `cards.diff` | `/cards/{card}/diff?format=unified\|stat` | `board:read` | `cardDiff(db, opUser, card)` + `unified-diff.ts` | `{ base, head, truncated, files: [{ path, additions, deletions, patch? }], filesTruncated }` |
| `desk.list` | `/desk?projectId&status=open\|closed&cursor&limit` | `desk:read` | `listDesk(db, op., key.orgId, …, { after, limit })` + `keyMayCloseDeskItem` per row (facts as `deskRefusalForKey` builds them) | `list(DeskItem)`: API-1 shape incl. `keyMayAct`, `keyRefusal` |
| `desk.history` | `/desk/history?cursor&limit` | `desk:read` | `listDeskHistory` | `list(DeskItem)` |
| `desk.get` | `/desk/{itemId}` | `desk:read` | `getDeskDto(db, op., id)` + `deskRefusalForKey` | `DeskItem` |
| `backlog.list` | `/projects/{projectId}/backlog?status&cursor&limit` | `backlog:read` | `listBacklog(ctx, opUser, …)` + `{ after, limit }` | `list(BacklogItem)` (API-1 shape) |
| `backlog.get` | `/backlog/{itemId}` | `backlog:read` | `getBacklogItem`, `linkedCardsOf` | `BacklogItem` |
| `ci.status` | `/projects/{projectId}/ci` | `ci:read` | handler logic of `GET /api/projects/:id/ci-checks`, `latestCiRunsByPath`, `latestCiResult` | `{ repos: [{ repoId, name, latest: { runId, commit, status, finishedAt } \| null }], environments: [{ env, ciStatus }] }` |
| `ci.runs` | `/projects/{projectId}/ci/runs?repoId&cursor&limit` | `ci:read` | `listCiRuns` + `{ after, limit }` | `list(CiRun)`, defined in 5.1 |
| `deploy.environments` | `/projects/{projectId}/environments` | `deploy:read` | `environmentsStatus(ctx, opUser, projectId)` | `{ data: [{ env, production, live: { commit, at }, health, releasedBy }] }` (fixed per-project set, not paged) |
| `deploy.runs` | `/projects/{projectId}/deploys?env&cursor&limit` | `deploy:read` | `listDeployRuns({ orgId, projectId, … , after, limit })` + `toRunDto` | `list(DeployRun)`: `{ id, env, production, commit, status, waitingFor, requestedBy, createdAt, finishedAt }` |
| `ada.report` | `/ada/report?date=` | `ada:read` | the `ceo_report` Desk item (`postCeoReport`'s row), see 5.2 | `AdaReport` (5.2) |
| `ada.decided` | `/ada/decided-for-you?since&cursor&limit` | `ada:read` | `listActions` + `{ after, limit }` | `list(Decision)` (API-1 shape) |
| `ada.messages` | `/ada/messages?cursor&limit` | `ada:chat` | thread query on the key's own Ada thread, found by `findKeyAdaThread(db, key.orgId, key.operatorUserId)` | `list(ThreadMessage)`; an empty page while API-4 has not created the thread |

### 5.1 Shapes API-1 left open (API-3 fixes them; API-6 puts them in the OpenAPI file)

```ts
CiRun = { id, repoId, commit, branch: string | null, trigger, status: 'queued'|'running'|'passed'|'failed'|'error'|'cancelled',
          requestedAt, startedAt: string | null, finishedAt: string | null,
          jobs: [{ name, status: CiJobStatus, durationMs: number | null,
                   failingStep: { name, index } | null,               // never failingStep.command
                   secrets: [{ name, supplied: boolean }] }] }        // names only, never values
```

The builder takes the status values from the existing `CiRun`/`CiJobStatus` types and does not invent new ones.

### 5.2 Ada's report

- Source: `SELECT … FROM desk_items WHERE org_id = $1 AND subkind = 'ceo_report' AND project_id IS NULL`. Without
  `date`, take the newest (`created_at DESC, id DESC`). With `date=YYYY-MM-DD`, take the newest with
  `data.digest.localDate = date`. None → 404 `report_not_found`.
- **Why it cannot use `DESK_VISIBLE` with the operator:** the item is org-level, which only org Owner/Admin see. API-1
  makes `ada:read` the grant; only the Owner creates keys (with a step-up). It reads the **same row** the web shows, so
  it is not a second data path.
- Shape (API-1 names, mapped from the stored row):

```ts
AdaReport = {
  id, date /* data.digest.localDate */, postedAt, fallback: boolean,
  needsYou:        [{ actionId, class, subject }],    // data.ceo.actions where mode = 'recommended'
  decidedForYou:   Decision[],                         // data.ceo.actions where mode = 'decided', joined to listActions rows
  handledByTheTeam:[{ cardRef, title, outcome }],     // from data.digest; builder maps from FloorDigest
  body: string, bodyTruncated: boolean                 // the markdown the web shows
}
```

`data.digest` is not returned raw, and neither are `scores`, `orderTurns` or `repeats`.

## 6. Pagination and bounds

### 6.1 Contract (API-1 §7.2, rev.: on the landed codec)

- `limit`: `pageLimit(req.query.limit)` from `packages/shared/src/public-api/cursor.ts`: default 50, **above 200 is
  clamped to 200** (API-2's landed behaviour; API-1 says "maximum 200" and does not say reject). Note: `pageLimit` also
  turns `0`, negative or non-numeric values into 50; the query schema therefore declares `limit` as an optional string
  and leaves the decision to `pageLimit`, so every list behaves the same.
- `cursor`: the landed `encodeCursor(position)` / `decodeCursor(cursor)`. The position is
  `[...sortValues, id, q]`, where `q = sha256(normalised filters).slice(0, 16)` (the "q" of API-1 §7.2). The codec
  allows at most 4 elements, which fits every list (the longest is the thread: `[createdAt, eventSeq, id, q]`).
  `decodeCursor` returning `null`, a position of the wrong length or types, or a `q` that differs from the current
  request's filters → 400 `invalid_cursor`. Timestamps go in as ISO strings with full precision (microseconds from
  Postgres as text, e.g. `to_char` or `::text`), so the keyset comparison does not lose ties.
- `paging.ts` (new, API-3) holds the two helpers every list uses:
  `readCursor(raw, filters, arity) -> { after: [...sortValues, id] | null }` and
  `pageOf(rows, limit, positionOf, filters) -> { data, nextCursor }`. Each query fetches `limit + 1` rows;
  `nextCursor` is set only when the extra row exists. An empty list returns `{ data: [], nextCursor: null }`.
  (API-1 named a DB-side `keysetPage(db, baseSql, …)`; it was not shipped, and the keyset `WHERE` lives in the seven
  queries' new `after` option instead, so a DB-side helper is not needed.)
- The cursor's internal layout differs from API-1's `{ v:1, sort, q }` text, but the cursor is opaque to clients, so
  this is not a contract change. API-6 documents it as opaque only.

### 6.2 Sort per list (each ends with the unique `id` as tie-breaker)

| List | Order | Notes |
|---|---|---|
| projects | `created_at desc, id desc` | paged in memory over the key's projects |
| cards, board columns | `updated_at desc, id desc` | the board uses the same order and filter hash (`stage` only) per column, so `nextCursor` continues in `/cards?stage=`. The order inside a column may differ from the web's (not part of the contract) |
| thread, handoffs | `created_at asc, id asc` | forward pages |
| desk | `created_at desc, id desc` | |
| desk history | `answered_at desc, id desc` | the existing `listDeskHistory` order, wrapped in the API cursor |
| backlog | `created_at desc, id desc` | |
| ci runs | `requested_at desc, id desc` | adds the missing tie-breaker to `listCiRuns` (only when `after` is given, so the web order stays the same) |
| deploy runs | `created_at desc, id desc` | |
| decided for you | `at desc, id desc` | |

Before trusting thread ties, the builder checks whether `threadMessages` orders by `event_seq`. If it does, the cursor
carries `(created_at, event_seq, id)` and the keyset compares that whole tuple.

### 6.3 Payload bounds (explicit markers, never silent)

- **Thread and handoff bodies:** at most 20 000 characters. A longer body is cut and gets `truncated: true` and
  `bodyLength`. At most 200 messages per page.
- **Diff:** the stored `truncated` flag is passed on. With `format=stat` no patch text is returned. With
  `format=unified` each file's `patch` is at most 100 000 characters (`patchTruncated: true` per file beyond that) and
  the files list at most 1 000 entries (`filesTruncated: true`). The default format is `stat`.
- **Card fields:** returned as stored. No thread, handoffs, transitions or activity inside `GET /cards/{card}`.
- **CI and deploy:** never `logTail`, `failingStep.command`, `evidence` details, secret values, deploy keys or tokens.
  Secrets appear only as `{ name, supplied }`.
- **Ada's report:** `body` at most 64 000 characters with `bodyTruncated`.
- **Desk item body:** at most 20 000 characters with `truncated: true`. `data` is not returned raw.

## 7. Risks

1. **Grants beyond the web view.** Deploy runs and Ada's report/decisions are Owner/Admin only on the web, and the
   operator is a Member. API-1 makes `deploy:read` and `ada:read` the grants. The routes read these without the web's
   admin check, but still inside the key's projects (deploy) or org (Ada). The test plan pins it down.
2. **Org-wide Ada report for a project-limited key** (open question 1). Until it is answered, the safe default applies.
3. **Viewer and personal fields** (`waitingOnYou`, `permissions`, `budget.canEdit`, `spend`, `my_snoozed_until`).
   Dropped by the projections and the response schemas; a snapshot test checks the key sets.
4. **Overlap:** GWP-387 and GWP-416..422 change `queries/desk.ts` and `ceo/`. API-3 only adds optional parameters
   there. `keyMayAct` follows API-2's never-list gate.
5. **API-4 adds non-GET routes on some of the same paths.** API-3's read-only test checks the read rows of the
   operations table and the routes of the read modules only.
6. **Audit hook (rev.):** read plugins registered outside `publicApiRoutes` would miss the `onSend` hook that writes
   the audit row's status. A test checks that a read request leaves an `org_api_log` row with status 200.
7. **Size:** about 900 to 1 300 changed lines. Large: a senior builder takes the first build.

## 8. Open questions (none blocks the build; the default is what gets built)

1. **Ada's report vs project-limited keys.** **Default:** serve `/ada/report` and `/ada/decided-for-you` only when
   `key.projectIds` covers every active project of the org; otherwise 403 `insufficient_scope` with
   `details.reason = 'ada_read_needs_all_projects'`.
2. **Card-level CI status.** API-1 has no such operation. **Default:** not built; `GET /projects/{id}/ci/runs?repoId=`
   plus the card's `branch` covers it.
3. **Limit above maximum: reject or clamp.** rev.: settled by the landed `pageLimit`: **clamp**.

## 9. Assumptions about dependencies (rechecked on 2026-12-21, see section 0)

1. rev. `authenticateOrgKey(ctx, req, reply, { operation, scope, rateClass })` → flat `OrgKeyAuth` (with
   `operatorUserId`); the handler does the 404 with `resolve.ts`/`assertKeyProject` and gets the operator
   `SessionUser` from `operatorOf`. (Landed.)
2. The operator is an org Member with active `project_members` rows for exactly `key.projectIds`. (Landed, confirmed.)
3. rev. `API_SCOPES` and `publicApiRoutes` (single file `routes/public-api.ts`) exist; API-3 creates
   `PUBLIC_API_OPERATIONS` in `packages/shared/src/public-api/operations.ts`.
4. rev. Landed: `encodeCursor`/`decodeCursor` (array position, ≤ 4 elements) and `pageLimit` (clamps). API-3 adds the
   filter hash in the position and `paging.ts`; no `keysetPage`.
5. `keyMayCloseDeskItem`, `involvementKindOfDesk` exported from `public-api/never.ts`. (Landed, confirmed.)
6. Error codes and `HttpError` body unchanged. (Landed, confirmed.)
7. API-4 creates the key's own Ada thread owned by the operator user; API-3 defines
   `findKeyAdaThread(db, orgId, operatorUserId)` for API-4 to reuse. (API-4 not landed; nothing contradicts it.)

## 10. Acceptance criteria → design

| AC | Where |
|---|---|
| GET per resource; path, shape and errors per API-1 | section 5; deviations of the card text from API-1 in section 2 |
| 401/403 for missing, invalid, revoked or expired keys and wrong scope | `authenticateOrgKey`, first statement of every handler, with the row from `PUBLIC_API_OPERATIONS` |
| No other org's or invisible data (404/403) | `resolve.ts` (org and `project_ids`, `assertKeyProject`) + web visibility with the operator (4.2, 4.3) |
| Default size, max, full walk without repeats or gaps, stable order | 6.1, 6.2 (`pageLimit` clamp, unique `id` tie-breaker, `limit + 1` probe, filter hash in the cursor) |
| Diff and thread bounded with a marker | 6.3 |
| No state change, GET only | 4.4 |
| Types exported from packages/shared; server type-checks | `public-api/read.ts` zod schemas used as `response: { 200: … }` |
| Same data as the web | the same functions, with the operator user; parity tests (section 11, point 2) |
| Tests pass; web unchanged | new `public-api-read-*.test.ts`; query changes are optional parameters; web routes untouched |

## 11. Test plan (server suite)

Seed: orgs A and B. Each has an Owner, a project with cards (a thread of 3 pages at `limit=2`, two messages with the
same `created_at`, handoffs, a stored `card_diffs` row with 3 files, a PR URL), Desk items (open, closed, org-level,
owner-reserved), backlog items, CI runs (two with the same `requested_at`), deploy runs, an environment with a secret
status, and two CEO reports. Org A has a second project the key does not cover. Keys (created with `createOrgApiKey`,
as `org-api-keys.test.ts` does): A-all (every read scope, both projects), A-narrow (project 1 only), A-noscope
(`projects:read` only).

1. **Shape:** each response parses with its `public-api/read.ts` schema. A snapshot of the key set per DTO shows no
   internal or viewer field.
2. **Parity:** for project 1, compare against the web route called with the Owner's session.
3. **Auth** (API-2's codes): no header, a bad key, a revoked key, an expired key → 401. A-noscope on each route → 403
   `insufficient_scope` with `details.required`.
4. **Isolation:** A's keys on B's project, card (id and ref), Desk item and backlog item ids → 404 with no data.
   A-narrow on project 2 → 404. The org-level Desk item never appears in `/desk`. A-narrow on `/ada/report` → 403.
5. **Paging (rev.):** default 50; `limit=500` returns at most 200 rows (clamped); walking `limit=2` returns every row
   exactly once, including rows with equal timestamps; a cursor reused with another filter → 400 `invalid_cursor`; a
   garbage cursor → 400 `invalid_cursor`; an empty list → `[]` and `null`; a board column with 51 cards has a
   `nextCursor` that `/cards?stage=` continues without repeats.
6. **Bounds:** a 40 000-character comment → `truncated: true`; `format=unified` on a stored diff with `truncated` →
   `truncated: true`; `format=stat` has no `patch`.
7. **Read-only:** row counts and `updated_at` (cards, desk_items, backlog_items, ci_runs, deploy_runs, events) are the
   same after calling every GET, apart from API-2's `org_api_log` and key columns. Every read row is `GET`, and
   POST/PUT/PATCH/DELETE on the read-only paths → 404.
8. **Secrets:** a known string in a CI `logTail`, a `failingStep.command` and a deploy secret value appears in no
   response.
9. **Table (rev.):** every route registered under `/api/v1` by `publicApiRoutes` (blog routes excluded) has exactly one
   `PUBLIC_API_OPERATIONS` row with the same method and path, and vice versa; a read request leaves an `org_api_log`
   row with its operation id and status 200.

Left for the tester: the manual comparison against a local deployment. API-6 owns the end-to-end test and OpenAPI.

## 12. Card Brief (for the builder)

Build every read row of API-1 §8.1 except `GET /me`. Contract: `docs/investigations/GWP-401-...md` §7.2, §7.4, §8.1.
Start from the landed API-2 code.

- Auth: `authenticateOrgKey(ctx, req, reply, opOf(id))` returns a flat `OrgKeyAuth` (`keyId`, `orgId`, `projectIds`,
  `effectiveScopes`, `operatorUserId`, ...). Then `resolve.ts` (404 via `assertKeyProject`; refs only inside the key's
  projects). Web queries get `key.operatorUserId`, or `operatorOf(ctx, key)` where they take a `SessionUser`.
- Create `packages/shared/src/public-api/operations.ts` (`PUBLIC_API_OPERATIONS`, `opOf`): read rows plus the 6 landed
  API-2 rows as data (same operation ids), rows shaped `{ operation, method, path, scope, rateClass }`.
- Read plugins in `routes/public-api/read-*.ts`, registered **inside** `publicApiRoutes` (`routes/public-api.ts`) so
  the `onSend` audit hook covers them.
- Lists: `{ data, nextCursor }`, `pageLimit` (clamps to 200), cursor = landed `encodeCursor([...sort, id, q])` with
  `q` = 16-hex filter hash; bad or mismatched → 400 `invalid_cursor`. Add optional `{ after, limit }` to
  `threadMessages` (forward), `searchCards`, `listDesk`, `listBacklog`, `listCiRuns` (+id), `listDeployRuns`,
  `listActions`; web callers unchanged.

Traps: `routes/board.ts` is the Boardroom (use `getBoard`); use only the card part of `getCardDetail`; the diff is the
stored `card_diffs.body` (keep `truncated`); Ada's report is the org-level `ceo_report` row, served only to keys that
cover all active projects; deploy runs need `deploy:read`, not the web admin check; never expose `logTail`,
`failingStep.command`, secret values or `data.digest`; GET only, no commands, events or dispatcher calls.
