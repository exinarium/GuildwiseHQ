# GWP-402 API-2: keys, scopes, audit and the operator identity (design)

Status: design. **The build waits for the API-1 design (GWP-401).** On 2026-12-20 GWP-401 was still in investigation
and no API-1 note was in either vault. This design covers everything the existing code decides. The points that API-1
decides are listed in section 9 and marked **[API-1]** in the text. Where API-1 differs on route names, header format,
storage or audit granularity, API-1 wins. The builder updates this file before writing code (section 9).

## 0. Reconciliation with the API-1 design (done before building)

The API-1 design (`GWP-401-…md`, merged) is binding and replaces this file where they differ. The differences:

| Point | This file said | API-1 decides (built to this) |
|---|---|---|
| Identity | New actor kind `api_key`, no user row (option A/C rejected) | An **operator user**: `users.kind = 'operator'` (widened CHECK `users_kind_check`, shared type widened), org Member, project membership per `card_access`. Commands run unchanged with that user. No new actor kind |
| Tables | `org_api_keys`, `org_api_key_requests` | `org_api_keys` (with `project_ids`, `card_access`, `ip_allow_list`, `operator_user_id`, mandatory expiry), `org_api_log`, `api_idempotency` (migration `3058`; `3057` was taken) |
| Secret | `gwo_<lookup>_<random>`, lookup by prefix | `gwo_` + 43 base64url characters, lookup **by hash**, 12-character display prefix, constant-time compare |
| Create | Admin + step-up | **Owner only** + step-up. List, audit and revoke: Owner and Admin |
| Scopes | 8 | 16 (API-1 4.1), with implications in `effectiveScopes` |
| Expiry | Optional, max 1 year | Every key has one: default 90 days, max 365 |
| Shared code | New `auth/api-keys.ts` | `api-keys/core.ts`; the blog key code moves into it later with unchanged behaviour |
| Audit | `org_api_key_requests` | `org_api_log` (400 days) |

Nothing here weakens security, so no owner question is needed.

## 1. Question

Add organisation-scoped API keys for the 2.0 public API. Each key has a name, is shown once, is stored hashed, can be
revoked and can expire, and records last-used and audit entries. A key carries explicit scopes. It acts as its own
named operator (`api-key:<name>`) and never passes an owner check. Keep the existing blog-platform keys working.

## 2. Findings (current code)

| Area | What exists | Consequence |
|---|---|---|
| `commands/blog-keys.ts`, `routes/blog-api.ts`, `routes/blog-platform.ts`, migration `1450_blog.sql` | Platform keys created by a super admin: `gwk_` + `randomToken(32)`, `sha256Hex` stored, 8-character prefix, scopes `blog:*`/`social:write`, `blog_api_log` per request (audit and rate limits). Events `ApiKeyCreated`/`ApiKeyRevoked` use `adminScope` (no org). Lookup is `WHERE key_hash=$1`. | These keys belong to the platform, not to an organisation. They use other scopes and have rate limits and an IP allow-list. **Merging them into the org model would be a category error.** Keep them separate and untouched. |
| `/api/v1/*` | Used today only by the blog agent API. `auth/origin-check.ts` exempts `/api/v1/` from the Origin check (bearer only, no cookies). | The 2.0 API lives under `/api/v1` as well [API-1]. The new keys must be told apart from `gwk_` by their prefix. |
| `auth/guards.ts` `requireSession/requireUser/requireOrg` | Cookie session only (`req.cookies[SESSION_COOKIE]`). They never read `Authorization`. | Every existing session route is unreachable with a key, which is deny-by-default by construction. Key management behind `requireOrgRole(..,'admin')` is session-only. |
| `auth/step-up.ts` `requireStepUp` | "Confirm it's you" freshness. Used on providers, devices, passkeys and other routes. | Use it on key create and revoke. |
| `packages/shared/src/events/envelope.ts` `ActorKind = user/agent/system/runner`; migration `0001_events.sql` `CHECK (actor_kind IN (...))` | The event actor is `{kind,id}` with `id` a uuid. | Add the kind `api_key` (id = key uuid), in the schema and in the DB CHECK. |
| `events/desk.ts` `DeskActorSchema kind: agent/user/system` | Desk `answeredBy`/`askedBy`/`by`. | Widen it with `{kind:'api_key', keyId, keyName}`. |
| `migrations/0008_shifts_threads.sql` `thread_messages.author_kind CHECK (user/agent/system)`; `commands/common.ts cardMessage` | Card thread messages. | Add `api_key` with `author_key_id` and `author_name` so a key's card comment renders as the operator. |
| `eventstore/acting.ts` `withActingAgent` | The CEO acts **with the Owner's rights** and rewrites the `user` actor to the agent. | **Do not copy this for keys.** A key must never borrow a person's rights. Use an explicit principal (section 4.4), plus a guard that refuses a `user` actor inside a key context. |
| Org audit log = `governance/audit-export.ts` | An export of `events` with `org_id`, where `actor_kind='user'` or the type is in `SYSTEM_AUDIT_TYPES`. The UI (`orgsettings/AuditTab.tsx`) is export only. | Extend the filter to `api_key` actors and the key lifecycle types, and add the key request rows (section 6). |
| `projections/platform-audit.ts` / `commands/platform.ts auditLog` | The **platform** (super admin) audit log, not the org one. | Not touched (the card's pointer to `platform.ts auditLog` is the wrong log for org keys). |
| Desk authority `queries/desk.ts canAnswerItem`, `shared/ceo/policy.ts reservedKeyOfDesk`, `OWNER_RESERVED_KEYS` | Person-based checks (card owner, project role, org role, addressee). The owner-reserved classification for desk items already exists for the CEO. | "Owner-only" for keys reuses `reservedKeyOfDesk` plus a fixed never-list (section 5). |
| `desk_items.topic` (migration 2100) | `environment`, `sandbox`, `tooling`, `tests`, ... | `desk:answer:environment` = `topic = 'environment'` exactly. |
| Commands (`cards.ts commentOnCard`, `backlog.ts addBacklogItem`, `desk.ts answerDeskItem`, ...) | Take `user: AuthSession['user']` and use it both for permission and for `userActor`. | Commands a key reaches need a principal parameter (section 4.4). Only the commands behind this card's routes change. |
| Migrations | Latest is `3056_*`. | New: `3057_org_api_keys.sql`. |

## 3. Options compared

**A. Separate org key table and a key-only route layer under `/api/v1` (recommended).** New `org_api_keys` plus
`org_api_key_requests`. A route is reachable with a key only if it is registered through `keyRoute()`, which requires a
declared scope. Session routes stay cookie-only. Blog keys are untouched.
Pros: deny-by-default by construction. Owner checks cannot be reached because no key route calls a session guard. The
blast radius is small. Cons: each external route has to be written as a key route (API-3/4/5 do that anyway).

**B. Let `requireOrg`/`requireUser` also accept a bearer key.** Every existing route becomes key-reachable unless it is
excluded, which is deny-by-**allow**. Hundreds of `user.id` permission checks would treat a key as some user.
Rejected: it breaks the card's security constraints.

**C. A synthetic "operator user" row per key in `users`.** It would reuse all user plumbing (names, joins, `Who`). But
any check of the form "is a member/owner" could be satisfied by accident, the users table carries login and email
semantics, and the platform audit's `isSuperAdmin` lookups would see a user. Rejected: it gives a key a person's shape.

**D. Merge blog keys into the new model.** Blog keys are platform-wide (no org) and have rate limits, IP lists and other
scopes. Rejected unless API-1 says otherwise. Requirement 8 then holds trivially: nothing about them changes.

## 4. Design

### 4.1 Secret format and verification

- Secret: `gwo_` + `lookup` (10 chars, base64url from `randomToken`) + `_` + `randomToken(32)`, for example
  `gwo_AbC123xYz9_<43 chars>`. **[API-1: header format and prefix.]** The `gwo_` prefix keeps it apart from blog `gwk_`
  keys: the blog regex `^Bearer\s+(gwk_…)` refuses it, and the new parser refuses `gwk_`.
- Header: `Authorization: Bearer gwo_…`. **[API-1]**
- Stored: `prefix = 'gwo_' + lookup` (non-secret, unique, shown in lists and logs) and `key_hash = sha256Hex(secret)`.
  A 256-bit random secret needs no slow hash (same reasoning as `blog-keys.ts`).
- Verify: parse the header → find the row by `prefix` (indexed) → `crypto.timingSafeEqual(Buffer.from(sha256Hex(given),'hex'),
  Buffer.from(row.key_hash,'hex'))`. Add `safeEqualHex(a,b)` to `crypto.ts`. The prefix lookup lets a **bad secret on a
  known prefix** be attributed to a key and its org, so it can be audited.
- Order of checks: malformed or unknown prefix → 401 `invalid_key` (server log only: no org to attribute it to, and the
  log line carries no header). Hash mismatch → 401 `invalid_key` + refusal audit (`bad_secret`). Revoked → 401
  `key_revoked`. Expired (`expires_at <= now`) → 401 `key_expired`. Org not operational (suspended or cancelled) → 403
  `org_suspended`. Missing scope → 403 `insufficient_scope`, body `{ error:'insufficient_scope', message, details:{
  required:'cards:write' } }`, and the message names the scope. **[API-1: error envelope.]**
- The key row is read on **every** request, with no cache, so revocation takes effect on the next request.

### 4.2 Data model (`apps/server/migrations/3057_org_api_keys.sql`)

```sql
CREATE TABLE org_api_keys (
  id            uuid PRIMARY KEY,
  org_id        uuid NOT NULL REFERENCES organizations(id),
  name          text NOT NULL,                  -- operator name, immutable
  prefix        text NOT NULL UNIQUE,           -- 'gwo_' + lookup, non-secret
  key_hash      text NOT NULL,                  -- sha256 hex of the full secret
  scopes        text[] NOT NULL CHECK (cardinality(scopes) > 0),
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz,
  expiry_noted_at timestamptz,                  -- when the expiry was written to the audit (once)
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES users(id),
  last_used_at  timestamptz
);
CREATE UNIQUE INDEX org_api_keys_name ON org_api_keys (org_id, lower(name));
CREATE INDEX org_api_keys_org ON org_api_keys (org_id, created_at DESC);

-- One row per key-authenticated request (the per-request audit).
CREATE TABLE org_api_key_requests (
  id       bigserial PRIMARY KEY,
  key_id   uuid NOT NULL REFERENCES org_api_keys(id),
  org_id   uuid NOT NULL,
  at       timestamptz NOT NULL,
  method   text NOT NULL,
  route    text NOT NULL,      -- the route pattern (/api/v1/cards/:ref/comments), never the raw URL
  scope    text,               -- scope the route required (null for a refusal before the scope check)
  status   integer NOT NULL,   -- 0 until onResponse fills it in
  result   text NOT NULL       -- 'ok' | 'refused:<reason>' | 'error'
);
CREATE INDEX org_api_key_requests_key ON org_api_key_requests (key_id, at DESC);
CREATE INDEX org_api_key_requests_org ON org_api_key_requests (org_id, at);

ALTER TABLE events DROP CONSTRAINT events_actor_kind_check;
ALTER TABLE events ADD CONSTRAINT events_actor_kind_check
  CHECK (actor_kind IN ('user','agent','system','runner','api_key'));
ALTER TABLE thread_messages DROP CONSTRAINT thread_messages_author_kind_check;
ALTER TABLE thread_messages ADD CONSTRAINT thread_messages_author_kind_check
  CHECK (author_kind IN ('user','agent','system','api_key'));
ALTER TABLE thread_messages ADD COLUMN IF NOT EXISTS author_key_id uuid;
```

Check the real constraint names with `\d events` and `\d thread_messages` in the test DB first. A later migration may
already have changed them. `ALTER TABLE ... CONSTRAINT` is not blocked by the append-only trigger, which covers
UPDATE/DELETE only.

- The name is immutable and unique per org for ever, revoked keys included, so `api-key:<name>` stays unambiguous in
  old audit entries. Validation: 1–60 chars, `^[A-Za-z0-9][A-Za-z0-9 ._-]*$`.
- Status is derived, never stored: `revoked` if `revoked_at`, else `expired` if `expires_at <= now`, else `active`.
- `expires_at` must be in the future at create time and at most 1 year ahead **[API-1 may set a different limit or
  none]**. Null means no expiry.
- last-used is throttled: `UPDATE org_api_keys SET last_used_at=$2 WHERE id=$1 AND (last_used_at IS NULL OR
  last_used_at < $2 - interval '60 seconds')`. It runs only after the request has passed every check (successful use).
  Make the window a named constant `LAST_USED_THROTTLE_MS = 60_000` in shared.

### 4.3 Scopes (`packages/shared/src/api-keys/scopes.ts`)

```ts
export const API_SCOPES = ['board:read','cards:write','desk:answer:environment','desk:answer:all',
  'backlog:write','ada:chat','deploy:test','events:subscribe'] as const;   // [API-1 may add more]
export const ApiScope = z.enum(API_SCOPES);
/** The only implication: desk:answer:all covers desk:answer:environment. Nothing else implies anything. */
export function effectiveScopes(s: readonly ApiScope[]): Set<ApiScope> {
  const out = new Set(s);
  if (out.has('desk:answer:all')) out.add('desk:answer:environment');
  return out;
}
export const API_SCOPE_LABEL: Record<ApiScope, string> = { /* one line each, for the create dialog */ };
```

Create request: `z.object({ name, scopes: z.array(ApiScope).min(1).max(API_SCOPES.length), expiresAt:
z.iso.datetime().nullable().optional() })`. An unknown scope fails the enum and gives 400 (validation error). Empty
scopes fail `.min(1)` and give 400. Duplicates are collapsed. There is no wildcard and no admin or owner scope, and the
catalogue type makes one impossible.

### 4.4 Principal and operator actor

`apps/server/src/auth/api-keys.ts` (the key guard) and `commands/api-keys.ts` (management):

```ts
export interface KeyPrincipal {
  kind: 'api_key'; keyId: string; orgId: string; name: string; prefix: string;
  scopes: ReadonlySet<ApiScope>;           // effective
}
export const keyActor = (p: KeyPrincipal) => ({ kind: 'api_key', id: p.keyId }) as const;   // common.ts
export const operatorName = (name: string) => `api-key:${name}`;                            // shared
```

- `requireApiKey(ctx, req, scope): Promise<KeyPrincipal>` runs the section 4.1 steps, writes the request row (like
  `blog-keys.ts`, with `status=0` filled in by an `onResponse` hook) and updates last-used. It **never reads cookies or
  `X-AOM-Org`**: the org is the key's own.
- `keyRoute(app, { method, url, scope, schema }, handler(req, reply, key))` is the **only** way to register a
  key-reachable route. `scope` is a required `ApiScope` (or `ApiScope[]`, all required), so a route without a declared
  scope does not compile. A unit test walks `app.printRoutes()` / a registry and asserts that every `/api/v1/` route
  outside the blog set was registered through `keyRoute` (deny-by-default proof).
- Commands a key reaches take a principal: `type Principal = { kind:'user'; user: AuthSession['user'] } | KeyPrincipal`,
  with `actorOf(p)` returning `userActor` or `keyActor`. Change **only** the commands behind this card's routes
  (section 4.6) by adding a `...As(ctx, principal, ...)` variant next to the existing function. The existing function
  calls it with `{kind:'user'}`, so session callers do not change.
- Authority for a key principal: the target (card, project, desk item, backlog item) must belong to `p.orgId`, otherwise
  404 (do not leak existence). The person checks (card owner, project role, org role) are replaced by the route scope
  and the never-list. A key **never** takes a branch that grants owner or manager rights.
- Defence in depth: `withActingKey(p, fn)` (an AsyncLocalStorage like `acting.ts`, but **refusing**, not rewriting).
  Inside it, `PgEventStore.append` throws if an input has `actor.kind === 'user'`. A command that still calls
  `userActor(...)` on a key path then fails loudly instead of attributing the action to a person.

### 4.5 Owner-only guards

A key can never pass them, because of the following:
1. Key management (`/api/org/api-keys*`), org settings, owner decisions, 2FA and ownership routes are session routes
   (`requireOrg*`/`requireUser`), and a key never yields a session.
2. Key routes never call `requireOrg`/`requireUser`, and the principal has no `role` field: `KeyPrincipal` is not
   assignable to `OrgAccess`/`Who`/`OrgActor`, so `isOrgOwner(key)` is a type error.
3. Desk: section 5.
4. A unit test feeds a `KeyPrincipal`-derived actor to `isOrgOwner`, `isOrgManager`, `canAnswerItem` and the owner check
   of `answerDeskItem`'s standing-order branch, and expects false or refusal every time.

### 4.6 Routes in this card

Management (session only, `requireOrgRole(ctx, req, 'admin')`, so a member gets 403 `org_role_required`; writes also
need `requireStepUp`). **[API-1 may rename them.]**

| Method | Route | Body / result |
|---|---|---|
| GET | `/api/org/api-keys` | `{ keys: OrgApiKeyDto[] }` (all, with status; never the secret or the hash) |
| POST | `/api/org/api-keys` | `CreateOrgApiKeyRequest` → `{ key: OrgApiKeyDto, secret: string }` (the only place the secret appears) |
| POST | `/api/org/api-keys/:id/revoke` | → `{ key: OrgApiKeyDto }`; idempotent; 404 for a key of another org |
| GET | `/api/org/api-keys/:id/audit?before=&limit=` | `{ entries: OrgApiKeyAuditEntry[], next }`: lifecycle events + request rows for this key, newest first |

`OrgApiKeyDto = { id, name, operator:'api-key:<name>', prefix, scopes, status, createdAt, createdBy:{id,name},
expiresAt, revokedAt, revokedBy:{id,name}|null, lastUsedAt }`.

Key routes (`keyRoute`) that prove the layer end to end. **[API-1 decides the names and which card owns each one.]**
If API-1 gives one of them to API-3 or API-4, build it here with API-1's exact name and shape, and leave the extension
to the later card. Do not invent a second route.

| Scope | Route | Command |
|---|---|---|
| `board:read` | `GET /api/v1/projects` (the key's org's projects: id, key, name) | read only |
| `cards:write` | `POST /api/v1/cards/:ref/comments` `{ body }` | `commentOnCardAs` (thread message author `api_key`) |
| `backlog:write` | `POST /api/v1/projects/:key/backlog` `{ title, description? }` | `addBacklogItemAs` |
| `desk:answer:environment` (route needs this; `all` covers it) | `POST /api/v1/desk/:id/answer` `{ answer, optionId? }` | `answerDeskItemAs` with the section 5 check |

`ada:chat`, `deploy:test` and `events:subscribe` are in the catalogue and can be granted, but this card adds no route
for them (other API cards do). The existing chat, deploy and event routes stay session-only, so a key cannot reach them.
The pg-event-store `subscribe` is not touched here. API-5 adds the key-authenticated stream with `requireApiKey(...,
'events:subscribe')`.

## 5. Desk answering with a key

`answerDeskItemAs(ctx, p: KeyPrincipal, id, req)`:

```ts
const KEY_NEVER_SUBKINDS = new Set([DESK_SUBKIND.workstationHold, 'manual_qa', 'approval_step',
  CEO_DECISION_SUBKIND, CI_BLOCKED_SUBKIND, /* phase subkinds via isPhaseDeskSubkind */]);
export function keyMayAnswer(item: Row, scopes: ReadonlySet<ApiScope>): { ok: true } | { ok: false; reason: string } {
  if (item.org_id !== orgOfKey) -> 404
  if (item.kind !== 'question' && item.kind !== 'escalation') -> refuse 'owner_only'
  if (reservedKeyOfDesk(item.kind, item.subkind)) -> refuse 'owner_only'   // OWNER_RESERVED_KEYS
  if (KEY_NEVER_SUBKINDS.has(item.subkind) || isPhaseDeskSubkind(item.subkind)) -> refuse 'owner_only'
  if (item.addressee_user_id) -> refuse 'owner_only'            // addressed to one person
  if (scopes.has('desk:answer:all')) return ok
  if (scopes.has('desk:answer:environment') && item.topic === 'environment') return ok
  -> 403 insufficient_scope (required 'desk:answer:all')
}
```

- An owner-only refusal is 403 `owner_only` ("only a person can answer this item"), whatever the scopes, and it is
  audited as a refusal.
- `req.ledger.scope = 'standing_order'` is refused for keys (403 `owner_only`): standing orders bind agents and need
  the project owner or an org admin.
- The card's decision policy (`owner_only`/`any_manager`) is about **which person** answers. It is not the owner-only
  class. Every card question has `owner_only` by default, so treating it as owner-only would make
  `desk:answer:environment` useless. This is the design's reading of "owner-only desk item". **[API-1 may tighten it.]**
- `answeredBy: { kind:'api_key', keyId, keyName }`. The ledger entry and the card-thread answer carry the operator.
  The event actor is `keyActor`.

## 6. Audit

Lifecycle events go on stream `orgapikey-<id>` with scope `{ orgId, projectId:null, audience:'system' }`. They are
not broadcast to browsers (check `browser-gateway/visibility.ts`; the page refetches over REST). They are still found by
the org export, which filters on `org_id`. The event types are new, so they do not clash with the blog `ApiKeyCreated`:

| Event | Actor | Payload (never the secret or the hash) |
|---|---|---|
| `OrgApiKeyCreated` | admin `user` | keyId, name, prefix, scopes, expiresAt |
| `OrgApiKeyRevoked` | admin `user` | keyId, name, prefix |
| `OrgApiKeyExpired` | `system` | keyId, name, prefix, expiredAt |
| `OrgApiKeyRefused` | `api_key` (the key) | keyId, name, prefix, reason (`bad_secret`/`revoked`/`expired`/`insufficient_scope`/`owner_only`), route, scope?, count |

- Expiry: a scheduler pass (`scheduler/scheduler.ts`, every minute) appends `OrgApiKeyExpired` for keys with
  `expires_at <= now AND expiry_noted_at IS NULL AND revoked_at IS NULL` and sets `expiry_noted_at`. A refused use of an
  expired key triggers the same write.
- Refusal flood control: at most one `OrgApiKeyRefused` per key and reason per minute. Repeats within the minute
  increment a counter that is carried in the next event's `count`. **[API-1: aggregation rules.]** Every refused request
  still gets its own row in `org_api_key_requests`.
- Per-request audit: one `org_api_key_requests` row per key-authenticated request (key, scope, route pattern, status,
  result). There is no sampling unless API-1 says so. **[API-1]**
- Actions done with a key are ordinary events with actor `api_key`, so they show in the export as the operator.
- Org export (`governance/audit-export.ts`): (a) the filter becomes `e.actor_kind IN ('user','api_key') OR e.type =
  ANY(...)` with the four lifecycle types added to `SYSTEM_AUDIT_TYPES`. (b) `actor_name` is resolved for `api_key`
  from `org_api_keys` as `api-key:<name>`, and `prefix` is added to the row. (c) Request rows are merged in by
  timestamp as type `ApiKeyRequest` (a two-cursor merge over both ordered batch sources). (d) The "Person" filter gains
  the org's keys as entries, with `actorUserId` generalised to `actorId`.
- Per-key view: `GET /api/org/api-keys/:id/audit` unions the `orgapikey-<id>` events, the events with `actor_id=<id>
  AND actor_kind='api_key'`, and the request rows, newest first, paged.

Secret hygiene:
- The plaintext exists only in the create handler's return value. It is never in an event, a DB row or a log.
- Add `'req.headers.authorization'` (already covered) and `'*.secret'` (already covered) to the redaction, and add a
  test that captures the log stream (`opts.logStream`) during create and use and greps it for the secret.
- The 400 for a malformed header must not echo the header value.

## 7. Web (`apps/web`)

- `api/queries/org-api-keys.ts`: `useOrgApiKeys`, `useCreateOrgApiKey`, `useRevokeOrgApiKey`, `useOrgApiKeyAudit`,
  modelled on `api/queries/blog.ts`.
- `components/orgsettings/ApiKeysTab.tsx`: a new tab `{ id:'api-keys', label:'API keys' }` in `pages/OrgSettings.tsx`,
  rendered only when `manager` (Owner/Admin), like `providers`. Members do not see the tab, and the server answers them
  403.
  - List: name, operator, prefix (`gwo_…`), scopes, status badge (active/expired/revoked), created (by), expires, last
    used. Revoked and expired keys stay listed.
  - Create dialog: name, scope checkboxes with `API_SCOPE_LABEL` (desk:answer:all shows "includes environment
    answers"), optional expiry date. The step-up prompt is the existing one. On success the dialog switches to a
    show-once panel: the full secret, a Copy button, and "You will not see this key again." Closing it clears the
    secret from state, and the secret is never put in the query cache (invalidate the list instead of `setQueryData`
    with the secret).
  - Revoke with a confirm dialog that names the key.
  - Audit drawer per key (`useOrgApiKeyAudit`).
- Actor rendering: wherever the actor kind or author kind is switched on (`CardDetail.tsx` thread, `chat/MessageList.tsx`,
  desk answered-by, the shared actor label helper if present), add `api_key` → `api-key:<name>` with a small "key"
  badge. Grep for `authorKind`, `answeredBy` and `actor.kind`, and update the mocks (`mocks/handlers.ts`, `mocks/db.ts`).
- Help: update `help/articles/organizations-and-roles.md` (tab list, plus a short "API keys" section) and the audit
  section (keys appear as `api-key:<name>`). Mirror the change in `assistant/pack/topics/organizations-and-roles.md`.

## 8. Acceptance criteria → design

| AC | Where |
|---|---|
| Secret shown once, never again | 4.1, 4.6 (only the POST returns `secret`), 7 (show-once panel, not cached) |
| Only hash + prefix stored; no plaintext in table/logs/events/audit | 4.1, 4.2, 6 (secret hygiene + log-capture grep test) |
| Scope allows; missing scope 403 naming it | 4.1 order of checks, 4.4 `keyRoute`, 4.6 |
| Revoked refused next request, expired refused, both listed with status | 4.1 (no cache), 4.2 (derived status), 4.6 list |
| Unknown or empty scopes refused | 4.3 zod enum + `.min(1)` + DB CHECK |
| desk:answer:environment vs all vs owner-only | 5 |
| Key actions show as the operator in events, audit, UI | 4.4 `keyActor`, 5 `answeredBy`, thread `author_kind`, 6 export, 7 rendering |
| Key cannot manage keys or pass owner checks | 4.5, 4.6 (management is session + admin + step-up) |
| last-used within the throttle window | 4.2 throttled UPDATE |
| Lifecycle and requests in the org audit and the per-key view | 6 |
| Admin-only page, member 403 | 4.6 `requireOrgRole('admin')`, 7 |
| Blog keys unchanged | 2, 3-D: no change to `blog_api_keys`, `blog-keys.ts`, `blog-api.ts`; the `gwo_`/`gwk_` prefixes are disjoint |

## 9. Reconcile with API-1 before building

The build is blocked on GWP-401. When the API-1 note is in the vault, the builder first compares it with this file on
the points below, edits this file where API-1 differs (API-1 wins), and commits that edit before writing any code:

1. Header format and secret prefix (`Authorization: Bearer gwo_…`).
2. Route names: management (`/api/org/api-keys*`) and the four proving routes in 4.6, and which card owns each.
3. The scope catalogue (any extra scopes) and the desk-topic mapping of `desk:answer:environment`.
4. Storage: the tables in 4.2, per-request rows versus aggregation or sampling, and retention.
5. The error envelope for 401/403 (`insufficient_scope` details).
6. The maximum expiry and whether "no expiry" is allowed.
7. Whether blog keys merge into this model (this design says no).

If API-1 contradicts this card on a point of **security** (a key reaching an owner check, a stored or logged secret,
allow-by-default routes), stop and ask the owner. Do not build that point.

## 10. Risks

- **Actor kind widening.** About 60 server sites switch on `actor.kind` or `actor_kind`. Code that assumes "not
  agent/system ⇒ user" could misread `api_key`. Grep `actor.kind`, `actor_kind`, `authorKind` and `kind === 'user'`
  and check each one. Most are `=== 'user'` checks, and those correctly exclude keys.
- **Projections** that read `thread_messages.author_kind` or join `users` on `actor_id` must tolerate a key id (a LEFT
  JOIN returns null). Rebuilds replay old events unchanged.
- **Event volume.** Request rows go to their own table, not to events, so the event store and the browser gateway do
  not grow per request.
- **Export performance.** The merge in 6(c) streams both sources in batches; neither is loaded whole.
- Out of scope (as the card says): rate limiting, OAuth, per-project restriction, webhooks, request-row retention.
  Suggest retention as a backlog item if API-1 does not cover it.

## 11. Tests (for the builder; integration tests run against Postgres, as `integrationTests: true`)

Unit: secret format and prefix; `safeEqualHex`; `effectiveScopes` (all ⇒ environment only); scope schema refuses an
unknown or empty list; `keyMayAnswer` matrix (environment/all/reserved/addressed/approval/standing order);
`KeyPrincipal`-derived actor refused by the owner guards; last-used throttle SQL; `keyRoute` registry test (no
undeclared `/api/v1` route).
Integration: create → `GET /api/v1/projects` 200 → revoke → 401 `key_revoked`; expired 401; a key without
`cards:write` on a comment gets 403 naming the scope; a comment with a key gives a `ThreadMessagePosted` with an
`api_key` actor and an export row `api-key:<name>`; a key with `desk:answer:all` on an owner-reserved item gets 403
`owner_only`; a bearer key on `/api/org/api-keys` gets 401 (no session); a member session gets 403; grep the rows of
`org_api_keys`, `org_api_key_requests` and `events`, plus the captured log stream, for the secret and expect none;
the blog-key suites still pass unchanged.
E2E (tester): the admin flow on the API keys tab, and a member does not see the tab.
