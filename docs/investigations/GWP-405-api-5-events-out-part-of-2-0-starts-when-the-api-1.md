# API-5: Events out (webhooks, replay and stream): design

Date: 2026-12-20. Revised 2026-12-21 after GWP-402 (API-2) landed: assumptions 1 and 4 changed (section 12). The other
assumptions held. Status: design for the build. Repository: GuildwiseHQ only.

Authoritative source: the API-1 design, `docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md` (card GWP-401, done; sections 6, 7.2, 7.4, 13). It is committed in the repository at that path. On 2026-12-20 it was **not** in either knowledge vault: API-1 section 14 itself says filing it in the vault (`projects/gwp/docs/`) is still to do. The card requirement "link the API-1 note on the card" is met by linking this repository path. Filing it in the vault is for the BA or Ada (`document.file`), not for this build.

Where the card and API-1 disagree, API-1 wins (card rule). Every difference is in section 2 and must be copied onto the card by the builder.

## Revision 2026-12-21 (what the landed API-2 changes)

What GWP-402 shipped:

- `org_api_keys` (migration `3058_org_api_keys.sql`);
- `users.kind = 'operator'`, with an operator user who is an org Member and has `project_members` rows;
- the full scope catalogue with `effectiveScopes` (`packages/shared/src/public-api/scopes.ts`);
- `keyMayCloseDeskItem` (`public-api/never.ts`);
- the cursor codec (`public-api/cursor.ts`);
- the Org settings "API keys" tab with `useOrgApiKeys`.

What API-1 planned for API-2 and did **not** land:

- the `PUBLIC_API_OPERATIONS` table;
- a route wrapper that hands `{ key, operator }` to the handler;
- `Idempotency-Key` handling (the `api_idempotency` table exists but nothing reads or writes it);
- `keysetPage`.

The design changes only where those gaps touch it:

- **Route glue (6.1).** Every `/api/v1` events and webhook route calls `authenticateOrgKey(ctx, req, reply, { operation, scope, rateClass })` from `commands/org-keys.ts` at the top of the handler. This is the pattern of the routes in `routes/public-api.ts`. The call returns `OrgKeyAuth`:
  - `keyId`, `orgId`, `name`, `scopes`, `effectiveScopes` (an array), `projectIds`, `cardAccess`, `operatorUserId`, `expiresAt`.

  When a command needs the operator as a user, it gets it from `operatorOf(ctx, key)` (`commands/org-key-actions.ts`). The routes are added inside `publicApiRoutes` (same file), or in a new plugin that installs the same `onSend` → `logOrgApiRequest` hook. Without that hook the audit row stays at status 0.
- **No operations table.** Operation ids are plain strings passed to `authenticateOrgKey`, as the existing routes do: `events.list`, `events.stream`, `webhooks.list|get|create|update|delete|rotate|ping`, `webhooks.deliveries.list|redeliver`. Section 6.1 lists them with scope and rate class, so a later operations table (API-6 needs one for OpenAPI) can take them over as they are. API-5 does **not** build that table.
- **No idempotency (deviation 9).** API-5 does not build `Idempotency-Key` handling. It would be shared middleware for every `/api/v1` write, and the API-2 write routes (comments, backlog, Desk) do not have it either. Webhook POST, PATCH and DELETE run without it. This is written on the card as a deviation, and a follow-up is suggested on the backlog.
- **Paging (6.1).** The deliveries list uses `encodeCursor`/`decodeCursor`/`pageLimit` from `@aom/shared`: default 50, maximum 200, which matches API-1. A small local keyset helper is added in `public-api/events/` (position `[created_at iso, id]`, `WHERE (created_at, id) < ($1, $2)`, fetch `limit + 1`). An undecodable cursor gives 400 `invalid_cursor`. The events replay list keeps its own limit (default 100, maximum 500), so it does not use `pageLimit`. Its cursor is the plain last seq string, as API-1 says.
- **Small consequences of the landed code:**
  - Migration number: the newest is `3060_*`, so use **`3061_api_webhooks.sql`** (or the next free one when the build starts).
  - `api_webhooks.key_id` references `org_api_keys(id)` and `org_id` references `organizations(id)`. `org_api_keys` is an operational table saved across projection rebuilds, so the three new tables must be added to `SAVED` in `apps/server/src/projections/rebuild.ts`, after `org_api_keys`, in the order webhooks → deliveries → attempts. Use `restoreWhere` `key_id IN (SELECT id FROM org_api_keys)` / `webhook_id IN (SELECT id FROM api_webhooks)` / `delivery_id IN (SELECT id FROM api_webhook_deliveries)`.
  - Revoking a key already removes the operator's org and project memberships (`projections/api-keys.ts`), so the feed finds nothing for it. Fan-out still marks the subscription `key_revoked` from `org_api_keys.revoked_at` / `expires_at` (5.3).
  - `keyMayAct` for Desk events: build `KeyDeskFacts` from the `desk_items` row exactly as `deskRefusalForKey` does (`ownerKeeps: () => true`, `dismissOnlyCloses(row)`). `keyMayAct = keyMayCloseDeskItem(facts, new Set(key.effectiveScopes)) === null`, and a throw counts as `false`. Do not call `deskRefusalForKey` itself, because it throws 404 for items outside the key's projects.
  - The web key picker reuses `useOrgApiKeys()` (`apps/web/src/api/queries/org-api-keys.ts`). It filters on the client for `status === 'active'` and for `events:subscribe` in `scopes`; implied scopes come from `effectiveScopes`. The new tab sits next to `{ id: 'api-keys', label: 'API keys' }` in `pages/OrgSettings.tsx`.
  - Stream transport: copy `routes/assistant.ts`, which hands a `PassThrough` to `reply.send(...)` with the SSE headers. The `onSend` audit hook then fires with status 200. Do not use `reply.hijack()`, because that skips the audit row.

## 0. The question

How does GuildwiseHQ send card, Desk, CI, deploy and Ada events to outside systems? The card asks for signed webhooks with retries and a delivery log, plus a stream if API-1 asks for one. It asks this without slowing down or breaking the action that caused the event, and without leaking data outside what the subscriber may see.

## 1. Findings

| # | Finding | Where |
| --- | --- | --- |
| F1 | API-1 decides **both** webhooks and an SSE stream, plus a replay list. All three read the event store's global `seq` and use one mapper, `toPublicEvent` (D4, section 6). So the stream is built here (card requirement 7, "if and only if the design asks"). | API-1 sections 1 (D4), 6.1, 6.3 |
| F2 | API-1 fixes the webhook data model (`api_webhooks`, `api_webhook_deliveries`), the headers, the signature (reuse `signWebhook`), the retry schedule (8 tries over about 44 h, ±10 % jitter), the auto-disable rule (72 h with no success, or 50 failures in a row), and 7-day retention. | API-1 section 6.4 |
| F3 | A subscription belongs to an **API key** (`key_id`, at most 10 per key), managed through `/api/v1/webhooks` with the scope `events:subscribe`. What a subscription receives is limited by what the key's **operator user** may see. | API-1 sections 3.3, 4.2, 6.1, 6.4 |
| F4 | Emitting needs no hook in the commands. Every catalogued action already appends domain events in its own transaction (`CardMovedByManager`, `StageCompleted`, `CardFinalized`, `CardCancelled`, `DeskItemCreated`, `QuestionRaised`, `QuestionAnswered`, `DeskItemResolved`, `CiRunStarted`/`Finished`, `DeployRun*`, `CeoActionTaken`, `CeoDecisionRecorded`, `CeoActionUndone`). The server already has a proven pattern that sweeps the event log after a stored cursor and runs after commit: `sweepEventTriggers` in `commands/schedule-triggers.ts` (lines 36-43 explain why it is a sweep and not a hook). | `packages/shared/src/events/{card,desk,delivery,ceo}.ts`, `commands/schedule-triggers.ts` |
| F5 | The reusable delivery code is in `commands/schedule-delivery.ts`: `isPrivateAddress` (exported), `assertWebhookUrl` (exported), `assertResolvesPublic` (private), `signWebhook` (exported), `postWebhook` (private, tied to schedule rows). In `@aom/shared`: `isRetryableStatus`. `schedule-delivery.ts` is imported by `scheduler.ts`, `commands/schedules.ts`, `commands/schedule-triggers.ts`, `runner-gateway/handlers.ts` and `test/schedules-generic.test.ts`. | `commands/schedule-delivery.ts` |
| F6 | Sealing secrets: `encryptFor(ctx, purpose, aad, plain)` / `decryptFor` (AES-256-GCM, a key per purpose, row-bound AAD) in `auth/secrets.ts`. Automation secrets use the older `encryptSecret`/`decryptSecret`. | `auth/secrets.ts` |
| F7 | Visibility: `EVENT_VISIBILITY_SQL` (`authz/scope.ts:139`) together with `eventAccess` (shared) and `sessionLevel` (`browser-gateway/visibility.ts`). Org-audience events are **stripped** for Members, and an operator user is always a Member (API-1 section 3.3; confirmed in `projections/api-keys.ts`). **Ada events are org-audience** (`streamId.ceo(orgId)`, `ceo/engine.ts:167`), so the plain visibility rule would never deliver `ada.*` to a key. API-1 section 6.2 still lists `ada.decision` under `ada:read`. Section 4 resolves this. | `authz/scope.ts`, `browser-gateway/visibility.ts`, `ceo/engine.ts` |
| F8 | `ctx.store.subscribe(handler)` sends live committed events in `seq` order. The `afterSeq` option is in the type but `PgEventStore.subscribe` ignores it: live only. The stream must replay from the database itself. | `eventstore/pg-event-store.ts:167` |
| F9 | The scheduler's main pass is one serialized chain (`Scheduler.run`/`triggers`). An HTTP call with a 10 s timeout inside it would hold up schedules. The schedule deliveries do this today (`deliverDue`, up to 20 calls one after another); this design must not copy that. | `scheduler/scheduler.ts` |
| F10 | Desk notice precedent: an `alert` `DeskItemCreated` with a notice-level sub-kind (`HR_DESK_SUBKIND.scheduleFailed`, `schedule-actions.ts:680`). Each sub-kind needs a row in `DESK_SUBKIND_LEVEL` (`packages/shared/src/desk/levels.ts`). | `commands/schedule-actions.ts`, `desk/levels.ts` |
| F11 | Org settings tabs are in `apps/web/src/pages/OrgSettings.tsx`. A tab called "Inbound webhooks" (the relay) already exists, and GWP-402 added "API keys" (`ApiKeysTab`). Org-admin routes use `requireOrg(ctx, req, { min: 'admin' })` (`routes/relay-integrations.ts`, `routes/public-api.ts` `orgApiKeyRoutes`). `PlatformApiKeys` is the **super-admin** blog key page. | web, server routes |
| F12 | Migrations: API-2 landed as `3058_org_api_keys.sql`, and the newest is `3060_*`. This card uses `3061` (or the next free number at build time). | `apps/server/migrations` |
| F13 | (2026-12-21) API-2 landed without `PUBLIC_API_OPERATIONS`, the idempotency handling and `keysetPage`. The key guard is `authenticateOrgKey` (per route). See "Revision" above. | `commands/org-keys.ts`, `routes/public-api.ts` |

## 2. Deviations from the card (API-1 wins; the builder copies this list onto the card)

1. **Stream: built.** API-1 asks for it. The card's size constraint suggested splitting it off, but the card's acceptance criterion requires it when the design asks. It costs about 150 lines on top of the shared replay query, so it stays in this card (risk recorded as large).
2. **Subscriptions belong to an API key** (`events:subscribe`), not to an org admin directly. Through the API, a key sees and changes only its own subscriptions. In the web page an Owner or Admin manages every subscription of the organization and picks, at creation, which key a subscription belongs to (section 6.3).
3. **Retries: 8 tries over about 44 h** (wait after try n: 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h, each ±10 %), not about 24 h. `Retry-After` is honoured, capped at 1 h. **410 Gone disables the subscription at once.**
4. **Auto-disable**: when there is no success for 72 h, or 50 deliveries fail in a row, not "the whole retry window". The Desk notice goes to the **key's creator** (the human who made the key). It is org-level, so Owner and Admins see it too.
5. **Delivery log retention: 7 days**, not 30.
6. **Event ids**: `evt_<seq>`. The envelope also carries `seq`, `apiVersion: "v1"`, `subject` and `actor`, and the event type list is API-1's (wider than the card's: `card.updated`, `card.blocked`/`unblocked`, `card.commented`, `card.handoff`, `deploy.requested`/`waiting_release`, `ada.report_posted`, `ada.message`, `ping`). For the card's "merged/finalized" the type is `card.done`. For "resolved/dismissed" it is `desk.item_closed` with `resolution`.
7. **Web page location**: an **Org settings > "Outgoing webhooks"** tab next to the API keys tab that GWP-402 added, not under Platform settings next to `PlatformApiKeys` (that page is for super admins and blog keys).
8. **Secret sealing**: `encryptFor(ctx, 'api-webhook-secret', <webhook id>, secret)`. API-1 says "like automation webhook secrets (`decryptSecret`)". `encryptFor` is the same mechanism with a key per purpose and the row id bound in. It is not hashed: the server needs the plaintext to sign.
9. **(2026-12-21) No `Idempotency-Key` on the webhook write routes, and no `PUBLIC_API_OPERATIONS` rows.** API-1 section 7 requires both, and both were API-2's to build, but they did not land. API-5 does not add them for its routes alone. A retried `POST /webhooks` can therefore create a second subscription (bounded by the limit of 10 per key). The operation ids are listed in 6.1 for the future table.

Additions the card needs and API-1 leaves open. They are additive under API-1's versioning rule (section 2), and each one gets its own operation id (6.1):

- an `x-guildwise-event-id` header (the card's AC asks for the event id in the headers);
- a per-attempt table `api_webhook_attempts` (the card's log asks for duration and next retry time for every try);
- `POST /api/v1/webhooks/{id}/deliveries/{deliveryId}/redeliver`;
- delivery list filters (`type`, `status`, `from`, `to`);
- a `dedupe_key` on deliveries (section 5.3).

## 3. Options considered

| Topic | Options | Choice |
| --- | --- | --- |
| Where events come from | (a) a hook in each command (`emit()` after `moveCardIn`, …); (b) sweep the event log after a cursor | **(b)**, as API-1 says and as `schedule-triggers.ts` does. It adds nothing to the originating action, not even the "single insert" the card allows. It cannot fail the action, and no event is lost on a crash or restart. The future write cards (GWP-428..431) are covered automatically, because they call the same commands. (a) would touch about 15 call sites and miss new ones |
| Cursor | one global cursor; or one per subscription (`api_webhooks.last_seq`) | **Per subscription**, as API-1 does. A disabled subscription can resume from where it stopped, within the 7-day window. Cost: one indexed read per active subscription per pass (at most 10 per key). There is an early exit when `max(seq)` ≤ every `last_seq` |
| Sending | inside the scheduler chain; or a separate in-process worker | **A separate worker**, not on the chain (F9): one delivery in flight per subscription, at most 8 overall, leased rows so a crash never loses or doubles a try |
| Ada visibility | plain operator visibility (no Ada events at all); or a per-family rule | **Per-family rule** (section 4.2): org-audience events pass only for the Ada family, only for keys with `ada:read`, and only as thin data |
| Secret storage | hash; `encryptSecret`; `encryptFor` | **`encryptFor`** (deviation 8) |
| Idempotency (2026-12-21) | build the shared `Idempotency-Key` middleware here; or leave it to a follow-up for all `/api/v1` writes | **Follow-up** (deviation 9). It is cross-cutting, the existing API-2 writes lack it too, and a half-applied rule would be inconsistent |

## 4. Event catalogue and mapping

### 4.1 Shared types (new `packages/shared/src/public-api/events.ts`, exported from `public-api/index.ts`)

```ts
export const PUBLIC_EVENT_API_VERSION = 'v1' as const;
export const PUBLIC_EVENT_FAMILIES = { card: 'board:read', desk: 'desk:read', ci: 'ci:read', deploy: 'deploy:read', ada: 'ada:read' } as const satisfies Record<string, ApiScope>;
export const PUBLIC_EVENT_TYPES = [
  'card.created', 'card.updated', 'card.moved', 'card.blocked', 'card.unblocked', 'card.commented', 'card.handoff',
  'card.done', 'card.cancelled', 'desk.item_opened', 'desk.item_closed', 'ci.run_started', 'ci.run_finished',
  'deploy.requested', 'deploy.waiting_release', 'deploy.started', 'deploy.finished', 'ada.decision',
  'ada.report_posted', 'ada.message', 'ping',
] as const;
export type PublicEventType = (typeof PUBLIC_EVENT_TYPES)[number];

export const PublicActorSchema = z.object({ kind: z.enum(['owner','person','agent','ada','key','system']), name: z.string() });
export const PublicSubjectSchema = z.object({ kind: z.enum(['card','desk_item','ci_run','deploy_run','ada_action','webhook']), id: z.string(), ref: z.string().optional() });
export const PublicEventSchema = z.object({
  id: z.string(),                      // `evt_<seq>`; `evt_ping_<uuid>` for a ping
  seq: z.number().int().nonnegative(), // 0 for a ping
  type: z.enum(PUBLIC_EVENT_TYPES), apiVersion: z.literal('v1'),
  occurredAt: z.iso.datetime(), orgId: z.string(), projectId: z.string().nullable(),
  subject: PublicSubjectSchema, actor: PublicActorSchema,
  data: z.record(z.string(), z.unknown()),   // narrowed per type by PUBLIC_EVENT_DATA[type]
});
export const PUBLIC_EVENT_DATA: Record<PublicEventType, z.ZodType> = { /* one strict z.object per type, table 4.3 */ };
export const PUBLIC_EVENT_EXAMPLES: Record<PublicEventType, PublicEvent> = { /* one documented example each */ };
/** `card.*`, `desk.item_opened`, ... -> does `type` match? Unknown patterns are refused at subscription time. */
export function matchesTypes(patterns: readonly string[], type: PublicEventType): boolean;
export const familyOf = (t: PublicEventType) => t.split('.')[0] as keyof typeof PUBLIC_EVENT_FAMILIES | 'ping';
```

The mapper (pure, in the same file or `public-api/event-mapper.ts`):

```ts
export interface MapInput { seq: bigint | number; type: string; payload: Record<string, unknown>;
  orgId: string; projectId: string | null; createdAt: Date; actor: PublicActor;   // resolved by the server
  lookup: { card(id: string): { ref: string; title: string; stage: string; status: string } | undefined } }
/** One public event or null (unmapped, or a step the catalogue does not publish). Data is thin: table 4.3 only. */
export function toPublicEvent(e: MapInput): PublicEvent | null;
export const MAPPED_INTERNAL_TYPES: readonly string[];      // for the SQL prefilter
export const ORG_LEVEL_INTERNAL_TYPES: readonly string[];   // Ada family only (4.2)
export function dedupeKeyOf(ev: PublicEvent): string | null; // 5.3
```

The output of every mapper is parsed with `PUBLIC_EVENT_DATA[type]` in tests and stripped to known keys in production: `z.object(...).strip()`, never `passthrough`.

### 4.2 Visibility (who gets what): one function for replay, stream and webhooks

`visiblePublicEvents(db, key, afterSeq, limit, filter)` (new, `apps/server/src/public-api/events/feed.ts`). `key` is the landed `OrgKeyAuth` shape, or the same fields read from the `org_api_keys` row by fan-out.

1. SQL prefilter on `events`: `seq > $after AND type = ANY(MAPPED_INTERNAL_TYPES)`, and either
   - `audience = 'project' AND project_id = ANY(<the key's project_ids ∩ the operator's visible projects>)`, or
   - `audience = 'user' AND user_id = <operator user id>` (for example `ada.message` in the key's own Ada thread, if that thread's events are user-scoped), or
   - `audience = 'org' AND org_id = key.org_id AND type = ANY(ORG_LEVEL_INTERNAL_TYPES)`, plus `ada:read` in the key's effective scopes.

   `ORDER BY seq LIMIT n`. The `events.seq` primary key serves it.
2. In code, per row: project and user rows must pass `eventAccess(operatorViewer, …) === 'full'`, then `sessionLevel(…) === 'full'` (`browser-gateway/visibility.ts`). Org rows skip `eventAccess`, because they are only the Ada types allowed in step 1.
   - `operatorViewer` is `{ kind: 'operator', userId: operatorUserId, orgRole: 'member', visibleProjectIds }`. `visibleProjectIds` is the operator's active `project_members` rows ∩ `key.projectIds`.
3. `toPublicEvent` drops what is not catalogued.
4. Family scope: `PUBLIC_EVENT_FAMILIES[familyOf(type)]` must be in `effectiveScopes(key.scopes)`. `ada.message` additionally needs `ada:chat` and must be in the key's own thread.
5. Filters: `matchesTypes(filter.types)`, and `filter.projectIds` (when set) contains `projectId`. Org-level Ada events have `projectId: null` and pass a project filter only when it is empty.

Org-level **Desk** items (DevOps approvals, vault conflicts, the webhook notice itself) are never sent to keys. The reads (API-3 `GET /desk`) hide them from a Member in the same way.

### 4.3 Mapping table (API-1 section 6.2, completed)

| Public type | Internal events | `subject` | `data` (strict) |
| --- | --- | --- | --- |
| `card.created` | `CardCreated` | card | `title`, `stage`, `status`, `repoId` |
| `card.updated` | `CardUpdated`, `CardSpecified` (and `CardRehomed` if present) | card | `fields: string[]` (names only) |
| `card.moved` | `CardMovedByManager`, `StageCompleted`, `CardClaimed`, `CardReopened` | card | `fromStage`, `toStage`, `status`. `StageCompleted` and `CardClaimed` have no status: take it from the card lookup at mapping time. The manager's `reason` is free text and is **not** sent |
| `card.blocked` / `card.unblocked` | `QuestionMadeBlocking` / `QuestionAnswered` with a non-empty `unblockedCardIds` (one event per card) | card | `deskItemId` |
| `card.commented` / `card.handoff` | `ThreadMessagePosted` with kind `comment` / `handoff`, on a card thread | card | `messageId`, `authorName` / `messageId`, `stage`, `outcome` |
| `card.done` | `CardFinalized` | card | `landed`: `prUrl` or `mergeCommit` or `pushedBranch`; `toStage` |
| `card.cancelled` | `CardCancelled` | card | `reason` (first 200 characters), `cause` |
| `desk.item_opened` | `DeskItemCreated`, `QuestionRaised` (dedupe 5.3) | desk_item (+ card `ref` when it has a card) | `itemId`, `kind`, `subkind`, `level`, `title`, `keyMayAct` |
| `desk.item_closed` | `DeskItemResolved`, `QuestionAnswered` (dedupe 5.3) | desk_item | `itemId`, `resolution` (`answered` for `QuestionAnswered`), `by` (name) |
| `ci.run_started` / `ci.run_finished` | `CiRunStarted` / `CiRunFinished` | ci_run | `runId`, `repoId`, `commit`, `status` (`passed`/`failed`/`error`; `running` when started) |
| `deploy.requested` / `waiting_release` / `started` / `finished` | `DeployRunRequested` / `DeployRunQueued`, `DeployRunCiWaiting` / `DeployRunStarted` / `DeployRunFinished`, `DeployRunRefused`, `DeployRunCancelled` | deploy_run | `runId`, `env`, `production`, `commit`, `status`, `waitingFor` |
| `ada.decision` | `CeoActionTaken`, `CeoDecisionRecorded`, `CeoActionUndone` (org-level, 4.2) | ada_action | `actionId`, `class`, `verdict` (`acted`/`decided`/`undone`), `summary` (`subjectLabel` or the first 200 characters of `decision`), `undoable` |
| `ada.report_posted` | `DeskItemCreated` with sub-kind `ceo_report` | desk_item | `itemId`, `date` |
| `ada.message` | `ThreadMessagePosted` in the key's own Ada thread (exists once GWP-428..431 / API-4 build it) | — | `messageId`, `authorName` |
| `ping` | `POST /webhooks/{id}/ping` only | webhook | `{}` |

- **Never sent:** `body`, `question`, `answer`, `note`, `editedBody`, `reason` of moves, `params`, `jobs`, `error` text, `health`/`smoke` detail, any key containing `secret`, `token`, `hash` or `password`.
- Fields read from the payload that turn out to be missing in an older event become `null`, and the event is still sent.
- `repoId` and `commit` for CI and deploy events are not in every payload: read them in the server enrichment step from `ci_runs` / `deploy_runs` (by `runId`), together with the card lookup.
- `level` and `keyMayAct` for Desk come from the `desk_items` row:
  - `level` from `deskLevelOf`;
  - `keyMayAct` from `keyMayCloseDeskItem(facts, new Set(key.effectiveScopes)) === null`, with the facts built as `deskRefusalForKey` builds them (Revision above);
  - when the row is gone, they are `null` and `false`.
- Actor (`actor.kind`, `actor.name`):
  - `system` / `runner` → `system`;
  - `agent` → `agent` with the agent's name;
  - a `user` whose `kind = 'operator'` → `key`, named with `operatorName(keyName)`; look up the key by `operator_user_id`;
  - the org Owner → `owner`;
  - another user → `person` with the display name;
  - Ada (`ceo_agent`) → `ada`.

  Names are resolved in one batched query per page.

## 5. Webhooks

### 5.1 Data (migration `3061_api_webhooks.sql`, or the next free number)

API-1 tables, completed. `key_id` references `org_api_keys(id)` and `org_id` references `organizations(id)` (both exist; keys are never deleted, only revoked). Add the three tables to `SAVED` in `projections/rebuild.ts` (Revision above).

```sql
CREATE TABLE api_webhooks (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations(id),
  key_id uuid NOT NULL REFERENCES org_api_keys(id),
  url text NOT NULL, description text NOT NULL DEFAULT '',
  types text[] NOT NULL, project_ids uuid[] NOT NULL DEFAULT '{}',
  secret_enc text NOT NULL, previous_secret_enc text, previous_until timestamptz,
  status text NOT NULL CHECK (status IN ('active','disabled')),
  disabled_reason text CHECK (disabled_reason IN ('paused','failing','gone','key_revoked')),
  last_seq bigint NOT NULL,
  last_success_at timestamptz, failing_since timestamptz, consecutive_failures int NOT NULL DEFAULT 0,
  created_by_user_id uuid,          -- the operator user (API) or the Owner/Admin (web)
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE INDEX api_webhooks_key ON api_webhooks (key_id);
CREATE INDEX api_webhooks_active ON api_webhooks (org_id) WHERE status = 'active';

CREATE TABLE api_webhook_deliveries (
  id uuid PRIMARY KEY, webhook_id uuid NOT NULL REFERENCES api_webhooks(id) ON DELETE CASCADE,
  seq bigint, event_id text NOT NULL, type text NOT NULL, dedupe_key text,
  body jsonb NOT NULL,                   -- the envelope, frozen at fan-out: every try sends the same bytes
  attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz, leased_until timestamptz,
  status text NOT NULL CHECK (status IN ('pending','delivered','failed')),
  last_http_status int, last_error text, created_at timestamptz NOT NULL, delivered_at timestamptz);
CREATE UNIQUE INDEX api_webhook_deliveries_seq ON api_webhook_deliveries (webhook_id, seq) WHERE seq IS NOT NULL;
CREATE UNIQUE INDEX api_webhook_deliveries_dedupe ON api_webhook_deliveries (webhook_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX api_webhook_deliveries_due ON api_webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX api_webhook_deliveries_list ON api_webhook_deliveries (webhook_id, created_at DESC, id);

CREATE TABLE api_webhook_attempts (
  id bigserial PRIMARY KEY, delivery_id uuid NOT NULL REFERENCES api_webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id uuid NOT NULL, attempt int NOT NULL, at timestamptz NOT NULL,
  http_status int, error text, duration_ms int NOT NULL, next_attempt_at timestamptz,
  redelivery boolean NOT NULL DEFAULT false);
CREATE INDEX api_webhook_attempts_delivery ON api_webhook_attempts (delivery_id, attempt);
```

- `body` is stored without any secret. It is at most a few hundred bytes, because events are thin.
- `last_error` and `error` hold at most 300 characters of the error message. They never hold the response body or request headers.

### 5.2 Shared helper (extract, no behaviour change): `apps/server/src/webhooks/outbound-http.ts` (new)

- Move `isPrivateAddress`, `assertWebhookUrl`, `assertResolvesPublic` (now exported) and `signWebhook` here.
- Add `postSignedJson(ctx, url, { headers, body, secrets: string[], timeoutMs = 10_000 }): Promise<AttemptResult & { retryAfterMs?: number }>`. It is the body of today's `postWebhook` without the schedule rows:
  - `assertWebhookUrl`, then `assertResolvesPublic`;
  - `redirect: 'manual'`, so a 3xx is a failure and is never followed;
  - the signature header is `secrets.map(s => signWebhook(s, ts, body)).join(', ')`;
  - the timestamp is in seconds from `ctx.clock`;
  - it reads and discards the response body;
  - it parses `Retry-After`.
- Move `AttemptResult` here.
- `commands/schedule-delivery.ts` keeps its exports by re-exporting (`export { isPrivateAddress, assertWebhookUrl, signWebhook } from '../webhooks/outbound-http.ts'`). Its private `postWebhook` becomes a thin caller of `postSignedJson` and keeps the `x-aom-*` and legacy `x-aom-signature` headers exactly as they are. `test/schedules-generic.test.ts` and every other importer stay unchanged and green.
- The SSRF rule: https only. `http:` is allowed only when `ctx.config.webhookAllowPrivate`, a test and dev setting that exists today. `assertWebhookUrl` accepts `http:` in general today, so the API-5 create and update paths add `if (u.protocol !== 'https:' && !ctx.config.webhookAllowPrivate) throw badRequest('invalid_url', 'the webhook URL must start with https://')`. Do this in the API-5 caller, not in the shared function, so automations keep their behaviour. The address is checked again at **every** try, because DNS can change.

### 5.3 Fan-out: `apps/server/src/public-api/events/webhook-fanout.ts` (new)

`fanOutWebhooks(ctx)`:

1. Read `head = max(seq)`. If no active subscription has `last_seq < head`, stop.
2. For each active subscription, oldest `last_seq` first, in a transaction:
   - `SELECT … FOR UPDATE SKIP LOCKED` (several server processes are safe);
   - `visiblePublicEvents(tx, key, last_seq, 200, { types, projectIds })`;
   - `INSERT` one delivery each with status `pending`, `next_attempt_at = now`, `event_id = evt_<seq>`, `dedupe_key`, `body`, `ON CONFLICT DO NOTHING`;
   - `UPDATE last_seq` to the last *scanned* seq, not only the last matched one;
   - commit, and loop while a page was full.
3. Load the key row (`org_api_keys`) with the subscription. A key with `revoked_at` set, or `expires_at <= now`, sets the subscription `disabled`/`key_revoked` and sends nothing. API-1 says "open webhooks of the key stop". The org must be operational (`isOrgOperational`), else skip.

**Dedupe** (`dedupeKeyOf`) is `desk.item_opened:<itemId>`, `desk.item_closed:<itemId>` and `card.unblocked:<card>:<deskItemId>`. A Desk item raised by both `QuestionRaised` and `DeskItemCreated`, or closed by both `QuestionAnswered` and `DeskItemResolved`, gives exactly **one** delivery per subscription (card AC "exactly one"). Replay and the stream apply the same rule within a page, and a mapper test covers the real command pairs (section 9).

When it runs: in `Scheduler.triggers()` right after `sweepEventTriggers`. It is DB-only and cheap, so it runs on every tick and on every notifier kick (750 ms). After it inserts anything, it kicks the sender.

**Pause and resume** (card "none for paused subscriptions"):

- A subscription paused by a person (`disabled_reason = 'paused'`) gets nothing for the events that happen while it is paused. On resume, `last_seq` is set to the current head.
- A subscription disabled for `failing` or `gone` catches up from its own `last_seq` on reactivation, as API-1 says, but never before the 7-day window: `last_seq = max(last_seq, first seq at or after now − 7 days) − 1`.

### 5.4 Sender: `apps/server/src/public-api/events/webhook-sender.ts` (new)

`deliverDueWebhooks(ctx, { maxInFlight = 8 })` runs **detached** from the scheduler chain. It has a single-flight guard (a new `kickWebhookSender()` in `Scheduler`, like `detached`) and is started on each tick, after fan-out, and on boot.

1. Claim with an `UPDATE … SET leased_until = now + 30 s … RETURNING` on the subquery `SELECT DISTINCT ON (webhook_id) id FROM api_webhook_deliveries d JOIN api_webhooks w … WHERE d.status='pending' AND d.next_attempt_at <= now AND (d.leased_until IS NULL OR d.leased_until < now) AND w.status='active' AND NOT EXISTS (another delivery of the same webhook leased and not expired) ORDER BY webhook_id, seq NULLS FIRST FOR UPDATE SKIP LOCKED LIMIT <free slots>`. This gives one in flight per subscription, the lowest due seq first. A delivery waiting for its retry does not hold back later ones (API-1).
2. Outside any transaction: `decryptFor` the current and the previous secret (the previous one while `previous_until > now`), then `postSignedJson` with these headers:

   ```
   content-type: application/json
   user-agent: GuildwiseHQ-Webhook/1
   x-guildwise-event: <type>
   x-guildwise-event-id: <evt_…>            (addition)
   x-guildwise-delivery: <delivery uuid>    (same on every try of this delivery)
   x-guildwise-timestamp: <unix seconds>
   x-guildwise-signature: sha256=<new>[, sha256=<old>]
   ```

   The body is `JSON.stringify(body)`, computed once per try and signed exactly as sent.
3. In one transaction, record the try. Insert an `api_webhook_attempts` row. Update the delivery: `attempts`, `status`, `next_attempt_at`, `last_http_status`, `last_error`, `leased_until = NULL`. Then update the subscription's health:
   - success: `last_success_at = now`, `consecutive_failures = 0`, `failing_since = NULL`;
   - failure: `consecutive_failures + 1`, `failing_since = coalesce(failing_since, now)`;
   - auto-disable (5.5).
4. A server restart or crash mid-try: the lease runs out and the try runs again. The delivery is at-least-once, the event id is the same, and the docs say receivers deduplicate by event id.

**Retry policy** (pure, shared `packages/shared/src/public-api/webhook-policy.ts`, new):

```ts
export const PUBLIC_WEBHOOK_MAX_ATTEMPTS = 8;
const WAITS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000]; // after try 1..7
export const publicWebhookBackoffMs = (attempt: number, rand = Math.random) =>
  Math.round(WAITS[Math.min(attempt, 7) - 1]! * (0.9 + 0.2 * rand()));
export type WebhookVerdict = 'ok' | 'retry' | 'final' | 'gone';
export function classifyWebhookResult(r: { httpStatus?: number; networkError?: boolean; urlRefused?: boolean }): WebhookVerdict;
// 2xx ok; 410 gone; isRetryableStatus (408, 429, 5xx), network error, timeout -> retry; URL refused (private) and other 3xx/4xx -> final
export const nextAttemptDelayMs = (attempt: number, retryAfterMs?: number, rand?: () => number) =>
  Math.max(publicWebhookBackoffMs(attempt, rand), Math.min(retryAfterMs ?? 0, 3_600_000));
export const shouldAutoDisable = (h: { consecutiveFailures: number; failingSince: Date | null; lastSuccessAt: Date | null; createdAt: Date }, now: Date) =>
  h.consecutiveFailures >= 50 || (h.failingSince !== null && now.getTime() - h.failingSince.getTime() >= 72 * 3_600_000);
```

A `retry` verdict on try 8 makes the delivery `failed`. A `final` verdict is `failed` at once. A `gone` verdict is `failed`, and the subscription is disabled with reason `gone`.

### 5.5 Auto-disable and the Desk notice

When `shouldAutoDisable` is true, or the verdict is `gone`, the same transaction sets `status='disabled'` and `disabled_reason`, and appends `ApiWebhookDisabled` (new event, org scope, audience `admin`-style org) and a `DeskItemCreated`:

- `kind 'alert'`, sub-kind `DESK_SUBKIND.webhookDisabled = 'webhook_disabled'` (new, a `notice` row in `DESK_SUBKIND_LEVEL`);
- org scope, `addresseeUserId` = the key's `created_by`;
- `subjectKey` `webhook_disabled:<id>`, so a repeat attaches to the open item;
- title `Webhook <host> was switched off`, body "No delivery succeeded since <failing_since> (<n> failed in a row). Fix the receiver, then switch it on again in Settings > Outgoing webhooks.";
- no URL path, no secret.

Pending deliveries of a disabled subscription stay `pending` and are not claimed. The 7-day retention deletes them.

### 5.6 Retention

`pruneApiWebhookDeliveries(ctx)` is added to `Scheduler.runMaintenance` (every 5 min). It deletes deliveries with `created_at < now − 7 days`, in batches of 1000; attempts go with them by cascade. It also clears `previous_secret_enc` after `previous_until`.

## 6. API

### 6.1 `/api/v1` (key auth through `authenticateOrgKey`, scope `events:subscribe`)

Each handler starts with `const key = await authenticateOrgKey(ctx, req, reply, { operation, scope: 'events:subscribe', rateClass })`. The routes go in `publicApiRoutes` (`routes/public-api.ts`), or in a new plugin that installs the same `onSend` → `logOrgApiRequest` hook. API-2's rate limits (read 120/min; write 30/min and 500/h) and audit rows apply unchanged. Idempotency is not applied (deviation 9).

| Operation | Operation id / rate class | Notes |
| --- | --- | --- |
| `GET /events?after=&types=&projectId=&limit=` | `events.list` / read | `{ data: PublicEvent[], nextCursor }` (the last seq as a string). `limit` defaults to 100, maximum 500. An `after` older than 7 days → 410 `replay_window_passed` with `details.oldestSeq` |
| `GET /events/stream?types=&projectId=&after=` | `events.stream` / read | SSE (6.2) |
| `GET /webhooks` | `webhooks.list` / read | This key's subscriptions only (keyset `created_at desc, id`) |
| `POST /webhooks` `{ url, types, projectIds?, description? }` | `webhooks.create` / write | 201 with the subscription + `secret` (once); `cache-control: no-store` |
| `GET /webhooks/{id}` | `webhooks.get` / read | – |
| `PATCH /webhooks/{id}` `{ url?, types?, projectIds?, description?, status?: 'active' \| 'disabled' }` | `webhooks.update` / write | `disabled` from the API = paused |
| `DELETE /webhooks/{id}` | `webhooks.delete` / write | 204. The deliveries go with it |
| `POST /webhooks/{id}/rotate-secret` | `webhooks.rotate` / write | `{ secret }` once. The old secret keeps signing for 24 h |
| `POST /webhooks/{id}/ping` | `webhooks.ping` / write | One immediate single try of `ping`, recorded in the log. 200 `{ delivery }` with the result |
| `GET /webhooks/{id}/deliveries?type=&status=&from=&to=&cursor=&limit=` | `webhooks.deliveries.list` / read | Deliveries with their attempts (no body). Keyset `created_at desc, id` with `encodeCursor`/`decodeCursor`/`pageLimit` (50 / maximum 200) and a local keyset helper (Revision) |
| `POST /webhooks/{id}/deliveries/{deliveryId}/redeliver` | `webhooks.deliveries.redeliver` / write | **Addition.** Allowed when the delivery is `delivered` or `failed` and still within retention. It is one immediate try, with no further retries. It records an attempt with `redelivery = true`, sends the same `event_id`, `body` and delivery id, and sets the delivery status from the result |

Rules:

- **Validation.** `types` has 1..50 entries. Each entry is a public type or `<family>.*`; `ping` is not subscribable. Every family must have its read scope in `key.effectiveScopes`, else 403 `insufficient_scope` with `details.required`. `projectIds` must be a subset of `key.projectIds`, else 404 `project_not_found` (`assertKeyProject`).
- **Limits.** At most 10 subscriptions per key → 409 `webhook_limit`. A URL may be at most 2048 characters.
- **Not found.** Another key's or another org's subscription → 404 `webhook_not_found` (never 403).
- **Errors.** `invalid_url` and `private_url` come from the checks (400). Errors are `HttpError` (`errors.ts`), as in API-2.
- **Secrets.** A secret never appears in any read, list or log line. The DTO carries `secretSet: true`, and `previousSecretValidUntil` during a rotation.

Shared DTOs (`packages/shared/src/public-api/webhooks.ts`, new): `WebhookSubscriptionSchema`, `CreateWebhookRequestSchema`, `UpdateWebhookRequestSchema`, `WebhookDeliverySchema` with `attempts: WebhookAttemptSchema[]` (`attempt`, `at`, `httpStatus`, `error`, `durationMs`, `nextAttemptAt`, `redelivery`), `DeliveryListQuerySchema`.

### 6.2 Stream (`apps/server/src/routes/public-api/events-stream.ts`, or in `routes/public-api.ts`)

1. Authenticate with `authenticateOrgKey` (`events.stream`, read). If the key already has 2 open streams, answer 429 `too_many_streams`. The count is an in-process `Map<keyId, n>`; with several app processes the cap is per process, which is noted in the docs.
2. Send `text/event-stream` with `cache-control: no-store, no-transform` and `x-accel-buffering: no`. Return a `PassThrough` through `reply.send(out)`, as `routes/assistant.ts` does, so API-2's `onSend` audit hook records status 200. Do not use `hijack`.
3. **Subscribe first.** `ctx.store.subscribe` pushes live events into a buffer. Then replay from `Last-Event-ID` or `?after` using `visiblePublicEvents` in pages of 500. Then flush the buffer, skipping `seq ≤ last sent`. The live path uses the same per-event filter (4.2 steps 2-5, with one batched lookup per event).
4. Messages: `id: <seq>\nevent: <type>\ndata: <envelope json>\n\n`.
5. Every 25 s, send `: hb` and re-check the key: read the `org_api_keys` row and the org status again (`checkLife` from `api-keys/core.ts`, `isOrgOperational`). Revoked, expired or org not active → close. Close after 1 h.
6. On close (and on `req.raw` `close`), unsubscribe and decrement the count.
7. An `after` older than 7 days → 410 before the stream starts.

### 6.3 Web session routes (`apps/server/src/routes/org-webhooks.ts`, new; `requireOrg(ctx, req, { min: 'admin' })`)

The routes are under `/api/org/webhooks…`, in the style of `orgApiKeyRoutes` in `routes/public-api.ts`. They cover:

- list (every subscription of the org, with key name, prefix and key status);
- create `{ keyId, url, types, projectIds?, description? }`, where the key must be active, in the org and hold `events:subscribe` plus the families' read scopes (checked with `effectiveScopes(row.scopes)`);
- update and pause/resume, rotate, delete, ping, deliveries list, redeliver.

They call the **same** command functions as the `/api/v1` routes (`commands/api-webhooks.ts`, new), with an `owner: { kind: 'key', keyId } | { kind: 'org_admin', userId, orgId }` argument. The key variant adds `WHERE key_id = $key`; the admin variant adds `WHERE org_id = $org`. A Member gets 403; another org's id gets 404. Changes are recorded as `ApiWebhookCreated`, `ApiWebhookChanged`, `ApiWebhookDeleted` and `ApiWebhookSecretRotated` (new events, org scope, `audience: 'system'` like the key events in `commands/org-keys.ts`; they show in the audit and never carry the secret or the URL's query string).

## 7. Web (`apps/web`)

- `apps/web/src/components/orgsettings/WebhooksTab.tsx` (new) is added to `OrgSettings.tsx` as tab `webhooks`, label **"Outgoing webhooks"**, for managers only, right after `{ id: 'api-keys', label: 'API keys' }`. It contains:
  - a list showing URL host, types, projects, the key, status (active, paused, switched off: reason) and last success;
  - **New webhook**: a key picker fed by `useOrgApiKeys()` (`api/queries/org-api-keys.ts`), filtered to `status === 'active'` with `events:subscribe`; then the URL, event families as tick boxes with expandable types (a family is offered only when the chosen key has its read scope, using `effectiveScopes`), projects (limited to the key's `projectIds`), and a description;
  - a **show-once secret dialog** with copy and the line "Copy it now. You will not see it again.";
  - pause/resume, rotate (also show-once), delete (with confirmation) and ping;
  - a **Deliveries** drawer per subscription: filters (type, status, time range), pages, the attempts of each delivery (time, status or error, duration, next retry), and **Redeliver** on delivered or failed rows.
- Hooks in `apps/web/src/api/queries/webhooks.ts` (new): `useOrgWebhooks`, `useCreateOrgWebhook`, `useUpdateOrgWebhook`, `useRotateOrgWebhookSecret`, `useDeleteOrgWebhook`, `usePingOrgWebhook`, `useWebhookDeliveries`, `useRedeliver`. Model them on `api/queries/org-api-keys.ts`: `gcTime: 0` on the mutations that return a secret, so the secret never lands in the query cache.
- When the org has no key with `events:subscribe`, the tab explains this and links to the API keys tab.
- Give stable `data-testid`s (`webhooks-tab`, `webhook-row`, `webhook-secret`, `webhook-pause`, `webhook-rotate`, `webhook-delete`, `deliveries-drawer`, `delivery-redeliver`) for the tester's E2E spec.

## 8. Docs

`docs/api/events.md` (new; API-6 links it from `docs/API.md`):

- the envelope and the type table with one example per type (generated from `PUBLIC_EVENT_EXAMPLES`; a unit test checks the doc lists every type);
- the headers;
- signature verification: API-1's worked example and the `verify` function, word for word;
- rotation with two signatures;
- retry schedule, auto-disable and 410;
- **at-least-once, dedupe by event id, ordering not guaranteed, order by `seq`**;
- replay, stream and resume;
- retention.

## 9. Tests (builder: unit and server tests; tester: E2E)

Shared unit tests:

- **Mapper coverage:** every public type except `ping` has at least one internal event. Every output parses with its strict schema. A recursive key scan finds no `body`, `answer`, `question`, `secret`, `token`, `hash`, `password` or `reason` (except `card.cancelled.reason`, which is capped at 200 characters).
- `matchesTypes`, including wildcards and unknown patterns refused.
- `PUBLIC_EVENT_FAMILIES` values are all in `API_SCOPES`.
- `classifyWebhookResult`: 408, 429, 500, 503, network error and timeout → retry; 400, 401, 404, 3xx → final; 410 → gone.
- `publicWebhookBackoffMs`: grows, stays within ±10 %, and there is no 9th try. `nextAttemptDelayMs` honours `Retry-After` and caps it at 1 h. `shouldAutoDisable` at 72 h and at 50 failures.
- **Signature:** the API-1 worked example gives exactly `sha256=2182aa68cff56b1d56bd8982aef574439b89c579751666f270b4a8e5be1f82d3`. The documented `verify` accepts it and rejects a changed body, a wrong secret and an old timestamp. During a rotation it accepts the old and the new secret.

Server unit tests, with the test DB and clock as in the existing server tests (`test/org-api-keys.test.ts` shows how to create a key and call `/api/v1`), and a local receiver on 127.0.0.1 with `webhookAllowPrivate` on:

- URL checks: `http://` is refused when `webhookAllowPrivate` is off; `localhost`, `10.0.0.1`, `169.254.169.254`, `[::1]` and a host that resolves to a private address are refused (stub `lookup`); a public https URL is accepted.
- Matching: type, family wildcard, project filter, a paused subscription, another org, a key without the family scope, an org-level Desk item (never sent), Ada events (sent only with `ada:read`).
- **Exactly one** delivery per matching active subscription, and none for a paused or non-matching one, for each of: a card move (`moveCardWithNotice`), a Desk question raised and answered, an alert created and resolved, `CiRunFinished`, `DeployRunFinished`, `CeoActionTaken`.
- **Emission isolation:** make `fanOutWebhooks` and the sender throw (a stub). `moveCardIn` returns as before, and the event is fanned out on the next pass.
- **Retries:** a receiver answering 500, 500, then 200 gives 3 attempts with the same event id and delivery id, and the status ends `delivered`. A receiver answering 400 gives 1 attempt, `failed`. 410 gives `failed` and the subscription switched off. A timeout (receiver sleeps past the timeout; the timeout is injectable in tests) is retried.
- **Restart:** a pending delivery with `next_attempt_at` due runs after a new `Scheduler` and context are built on the same DB. An expired lease is taken again.
- **Auto-disable:** after 72 h of failing (test clock), `status` is `disabled`/`failing`, exactly one `webhook_disabled` Desk item exists (`subjectKey`), and further events are not claimed.
- **Key revoked:** after `revokeOrgApiKey`, the next fan-out sets `key_revoked` and sends nothing.
- **Log:** filters, keyset pages with no repeats, a bad cursor gives 400 `invalid_cursor`, retention deletes rows older than 7 days, redeliver adds an attempt with the same event id.
- **Auth:** a key without `events:subscribe` → 403; another key or another org → 404 and an empty list; a Member on the web routes → 403. The secret appears only in the create and rotate responses (snapshot the DTO keys) and never in the logged lines (spy on `ctx.log`). The `org_api_log` row of each call ends with the real status (including the stream: 200).
- **Rebuild:** a projection rebuild keeps `api_webhooks`, deliveries and attempts (the `SAVED` entries).
- **Stream:** connect, receive a live event, reconnect with `Last-Event-ID` and receive the missed events in order, then a third stream → 429.
- **Regression:** `test/schedules-generic.test.ts` and the other schedule tests are unchanged and green after the extraction.

Web unit tests (next to `apps/web/src/test/api-keys-tab.test.tsx`): the tab renders for an admin and not for a Member, the key picker lists only eligible keys, the show-once dialog, and the redeliver button.

**E2E (tester, new spec; no existing spec changes are needed):** an admin opens Outgoing webhooks, creates a webhook (the secret is shown once), sees it listed, pauses and resumes it, rotates the secret, opens the deliveries (after a ping), redelivers, and deletes it. The spec `e2e/tests/org-api-keys.spec.ts` shows how to create the key first.

Suites left to the testers: E2E, and any server suite that needs a running server.

## 10. Build order (one card; group `public-api`)

0. GWP-402 has merged (checked 2026-12-21). Use the landed names from the Revision section. Record the API-1 path and the deviations (section 2, including 9) on the card.
1. Shared: events catalogue, mapper, policy, DTOs, examples, and their unit tests.
2. Extract `webhooks/outbound-http.ts`. Schedule tests stay green.
3. Migration, `SAVED` entries, `public-api/events/feed.ts` (visibility and enrichment), fan-out, sender, retention, scheduler wiring.
4. Commands and routes: `/api/v1` events replay and webhooks, then the org web routes.
5. Stream.
6. Web tab and hooks.
7. Docs, then the card notes listing the deviations (section 2).

## 11. Acceptance criteria → design

| AC | Where |
| --- | --- |
| API-1 note linked, deviations written | Intro, section 2, step 0/7 of section 10 |
| Versioned shared catalogue with an example per type | 4.1, 4.3, 8 |
| Admin CRUD, pause, rotate; non-admin or other org → 403/404 | 6.1, 6.3, tests in section 9 |
| http and private URLs refused | 5.2, section 9 |
| Secret shown once, sealed, never logged | 5.1, 6.1, deviation 8, section 9 |
| Exactly one delivery per matching enabled subscription (card, Desk, CI, deploy, Ada) | 4.2, 4.3, 5.3 (dedupe), section 9 |
| Signature headers verify; tamper and wrong secret fail | 5.4, section 8, section 9 |
| A failure never breaks the action | 3 (sweep), 5.3, section 9 |
| Retries for 500 and timeout, none for 400 and 410, same event id | 5.4, section 9 |
| A pending retry survives a restart | 5.1 (persisted), 5.4 (lease), section 9 |
| Auto-disable plus a Desk item | 5.5 |
| Delivery log: fields, filters, pages, retention | 5.1, 5.6, 6.1 |
| Redeliver with the same event id | 6.1 |
| Stream if the design asks | F1, 6.2 (built) |
| Web page | 7 |
| Typecheck, lint, unit and E2E | section 9 |

## 12. Assumptions about GWP-402 (API-2), checked against the landed code on 2026-12-21

1. **Revised.** API-2 provides `org_api_keys` with the expected columns. It does **not** provide a wrapper that gives `{ key, operator }`, the `PUBLIC_API_OPERATIONS` table or `Idempotency-Key` handling. The guard is `authenticateOrgKey(ctx, req, reply, { operation, scope, rateClass })` → `OrgKeyAuth`, with rate limits, audit rows and `HttpError` codes; the operator comes from `operatorOf`. Change: route glue per the Revision section and 6.1, operation ids as strings, no idempotency (deviation 9, follow-up on the backlog), `SAVED` entries for the new tables.
2. **Holds.** The scope catalogue has `events:subscribe`, `board:read`, `desk:read`, `ci:read`, `deploy:read`, `ada:read` and `ada:chat` (`ada:chat` implies `ada:read`; `effectiveScopes` is in `@aom/shared`).
3. **Holds.** The operator user is an org Member (`org_members.role = 'member'`) with `project_members` rows for the key's projects (`projections/api-keys.ts`), and `EventViewer.kind` accepts `'operator'`. Revoking the key removes those memberships.
4. **Revised.** API-2 ships the cursor codec (`encodeCursor`, `decodeCursor`, `pageLimit`, default 50 / maximum 200), but **no** `keysetPage`. Change: the deliveries list uses the codec with a small local keyset helper (Revision section); the replay list keeps its seq cursor and its own limit of 500.
5. **Holds.** `keyMayCloseDeskItem(facts, scopes)` exists in `public-api/never.ts`; `null` means the key may act. Build the facts like `deskRefusalForKey`.
6. **Holds.** Org settings has the "API keys" tab (`ApiKeysTab`) and `useOrgApiKeys()` returns `OrgApiKeyDto[]` with `scopes` and `status`, which the key picker filters on the client.

API-4 (key Ada thread) is not required: `ada.message` stays mapped but quiet until that thread exists.

## 13. Risks

- **Size**: about 1500 changed lines with tests (shared, server, migration, web, docs), so risk large. If the build runs over budget, split the **stream** (6.2) and the web deliveries drawer into a follow-up card. Everything else depends on nothing from them.
- **Leakage**: the mapper uses strict schemas and is covered by the key-scan test. Visibility goes through one function for all three channels.
- **Admin creating a webhook on an owner-made key** sends the key's view to a URL an admin chose. This is accepted, because the key already grants that view and the event is audited. A step-up on create can be added later if the owner wants one.
- **Fan-out cost** grows with subscriptions × events. It is bounded (10 per key, page 200, prefiltered by type and project). Watch `fanOutWebhooks` duration in logs.
- **Multi-process**: the stream cap is per process (documented). Claims use `SKIP LOCKED` and leases, so several processes are safe.
- **No idempotency (2026-12-21)**: a client that retries `POST /webhooks` after a network error can create a duplicate subscription. It is bounded by the limit of 10 per key and visible in the list. It goes away when the shared idempotency follow-up lands.
