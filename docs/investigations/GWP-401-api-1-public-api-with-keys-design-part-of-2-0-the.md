# API-1: Public API with keys (/api/v1): design

Date: 2026-12-20. Status: **design**, checked by the architect (section 14). The owner's approval is not needed. Build cards API-2 to API-6 start from this document (section 13).

**Names.** A name marked **(new)** does not exist yet. Every other code name was checked in this repository on 2026-12-20, except that the first version wrongly listed `users.kind` as new: it exists and is widened (section 3.3).

## 0. The question

How do outside systems, the owner's own tools and later a mobile companion do what the owner does in the app, through one versioned API (`/api/v1`) with API keys? The API must stay safe:

- a key is a named operator, never the owner;
- no key can do the owner's reserved decisions, recipe approvals or security approvals;
- passkey approvals stay on the device;
- everything a key sends is outside content.

It must also be a thin layer over the server commands that already exist, not a second implementation.

## 1. Summary of the decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | New **organization API keys** (`gwo_…`) in their own tables (`org_api_keys`, `org_api_log`). The blog keys (`gwk_…`, `blog_api_keys`) stay separate. The key *mechanism* in `commands/blog-keys.ts` (format, hash, show-once, expiry, IP list, scope check, rate counting, audit row) moves to one shared module that both use | Blog keys are platform keys (super admin, `orgId: null`). Org keys reach one organization's projects. One table for both would let a mistake turn a platform key into an org key, or the other way round. One shared module means one implementation of the security-critical parts (section 9) |
| D2 | A key acts through an **operator user** (new): a `users` row with `kind = 'operator'` (new column). It cannot sign in. It is an organization **Member**, never Owner or Admin, with project memberships the key's creator chose. Every server command is called with this user | Every command already takes `AuthSession['user']` and checks permissions from that user (`canAnswerItem`, `canManageCard`, `loadVisibleCard`, `orgRoleOf`). With an operator user these checks apply unchanged. Owner-only checks (`requireOwner`, `role !== 'owner'`) refuse it. Every event and message is recorded under the key's name |
| D3 | A **never-list** enforced in three places: no route exists for it; one pure gate `keyMayCloseDeskItem` (new) runs before every Desk call; and the operator is never an owner or admin | Defence in depth. Each layer has its own test (section 5) |
| D4 | **Events: both** signed webhooks and a resumable stream (Server-Sent Events), plus a replay list. All three read the same source: the event store's global `seq` | Webhooks suit servers with a public address. Tools behind NAT, command-line tools and a phone app cannot receive webhooks, so they use the stream. With one source and one mapper, "both" is not two implementations. `seq` gives ordering and resume for free |
| D5 | Webhook signature: **reuse** `signWebhook` (`commands/schedule-delivery.ts`). That is `sha256=` + hex HMAC-SHA256 of `<timestamp>.<body>` in `X-Guildwise-Signature`. The SSRF checks are reused too (`assertWebhookUrl`, `assertResolvesPublic`) | Receivers of automation webhooks already verify this scheme. The edge already removes this header from its logs |
| D6 | Ada chat through a key is a **wake with `untrusted: true`** (`enqueueWake`, `ceo/gateway.ts` origin `wake`). It is never an owner turn | `evaluatePolicy` already handles untrusted wakes: owner-reserved actions become a recommendation, `HARD_NEVER` is denied, and staffing and deploy actions are only recommended. The owner's inline confirmations stay with his own session |
| D7 | A test deploy goes through **`requestDeployRun`** with a new requester kind `operator` (new). The API refuses every production target before the call. `releaseDecision` then decides: a run waits for the owner unless the recipe says `auto` on a non-production environment; for an operator requester on production it always waits for the owner (new rule, API-4) | The key asks for a deploy. Whether it is released stays with the recipe and the owner |
| D8 | One operation table **`PUBLIC_API_OPERATIONS`** (new, `packages/shared/src/public-api/operations.ts`) is the single source for route registration, the scope check, the rate class, the idempotency rule and the OpenAPI file | The scope map, the server and the documentation cannot drift. A unit test compares the registered routes with the table |
| D9 | No Guildwise Cloud change is needed for 2.0. One optional Cloud hardening card is suggested for the backlog (section 11) | The Cloud edge already sends `/api/v1/*` to the app and already removes `Authorization` and `X-Guildwise-Signature` from its logs |

## 2. Where it lives

- **Prefix.** `/api/v1/` already exists for the blog: `/api/v1/blog/*` and `/api/v1/social/*` (`routes/blog-api.ts`). The cookie Origin check already skips `/api/v1/` (`auth/origin-check.ts` line 12). The new routes use only these first segments: `me`, `projects`, `cards`, `desk`, `backlog`, `ada`, `events`, `webhooks`. None of them collides with `blog` or `social`. A unit test asserts that no new route starts with `/api/v1/blog` or `/api/v1/social`.
- **Router.** A new plugin `publicApiRoutes(ctx)` (new, `apps/server/src/routes/public-api/*.ts`) is registered next to `blogApiRoutes`. Session cookies are never read on these routes. A request that has a cookie and no key gets 401 `invalid_key`.
- **The runner's app API** (`apps/runner/src/app-api/server.ts`) is **not reused** and not affected. It is a 127.0.0.1-only API for the desktop app on the same computer, with its own token. It belongs to a different trust boundary and has nothing in common with the public API.
- **Versioning.** Everything is under `/api/v1`. Adding fields, operations, event types or error codes is not a breaking change, and clients must ignore unknown fields. Removing or renaming a field, changing a type or meaning, or making an optional input required needs `/api/v2`, which runs next to v1 for at least 6 months. Every response carries `Guildwise-Api-Version: 1`.

## 3. Keys

### 3.1 Data model (new, migration in API-2)

```sql
-- users.kind already exists (migrations/1310_organizations.sql: DEFAULT 'user', CHECK kind IN ('user','super_admin')).
-- API-2 only widens the CHECK constraint (drop and re-add); the default and the existing rows stay.
ALTER TABLE users DROP CONSTRAINT <existing kind check name>;
ALTER TABLE users ADD CONSTRAINT users_kind_check CHECK (kind IN ('user','super_admin','operator'));

CREATE TABLE org_api_keys (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL,                       -- 1..80, unique among the org's active keys
  prefix           text NOT NULL,                       -- first 12 chars of the secret, shown in lists
  key_hash         text NOT NULL UNIQUE,                -- sha256 hex of the full secret; the secret is never stored
  scopes           text[] NOT NULL,
  project_ids      uuid[] NOT NULL,                     -- the projects it reaches (at least one)
  card_access      text NOT NULL CHECK (card_access IN ('own','all')),
  ip_allow_list    text[] NOT NULL DEFAULT '{}',
  operator_user_id uuid NOT NULL REFERENCES users(id),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,                -- default created_at + 90 days, at most + 365 days
  revoked_at       timestamptz, revoked_by uuid REFERENCES users(id),
  last_used_at     timestamptz, last_ip inet
);
CREATE UNIQUE INDEX org_api_keys_name ON org_api_keys (org_id, lower(name)) WHERE revoked_at IS NULL;

CREATE TABLE org_api_log (                              -- the audit trail and what the rate limits count
  id bigserial PRIMARY KEY, key_id uuid NOT NULL, org_id uuid NOT NULL, at timestamptz NOT NULL,
  method text NOT NULL, route text NOT NULL,            -- the route template (/api/v1/cards/{id}), never the raw URL
  operation text NOT NULL,                               -- operation id from PUBLIC_API_OPERATIONS
  rate_class text NOT NULL, status int NOT NULL, code text,   -- error code when refused (never_by_key, ...)
  subject_kind text, subject_id text, ip inet, idem_digest text
);
CREATE INDEX org_api_log_key_at ON org_api_log (key_id, at);
CREATE INDEX org_api_log_org_at ON org_api_log (org_id, at);
```

Retention: `org_api_log` keeps 400 days. The existing hygiene sweep deletes older rows.

### 3.2 Rules

| Property | Rule |
| --- | --- |
| Named | The name is required, 1 to 80 characters, and unique among the organization's active keys. The name shows wherever the key acted: in threads, on the Desk, in Ada's report and in the audit |
| Secret | `gwo_` + 43 characters of base64url (32 random bytes, `randomToken(32)`). It is **shown once**, in the create response only. The page says: "Copy it now. You will not see it again." |
| Stored hashed | Only `sha256Hex(secret)` is stored, and `prefix` for display. A high-entropy secret needs no slow hash (same reasoning as `blog-keys.ts`). The lookup is by hash, and the comparison is constant-time |
| Who | **Create**: the organization **Owner** only, with a fresh step-up (`requireStepUp`, as for grant approvals). A key decides who may act, which is "always yours" (GW2-07 section 5, `HARD_NEVER` `org.security`). **List, audit, revoke**: Owner and Admins. Revoking is saying no, so it needs no step-up. Ada has no action for keys, and no key can manage keys |
| Scopes | Chosen at creation and fixed for the key's life. A key's scopes can never be widened: create a new key instead. Name, IP list and a shorter expiry may be changed |
| Projects | At least one project. The operator user gets a `project_members` row per project, with role `manager` when `card_access = 'own'` and role `owner` with `org_grant = false` when `'all'` (UI wording: "Only cards it created" / "All cards in these projects"). A project created later is not added automatically |
| Expiry | Optional for the creator, but every key has one: default 90 days, at most 365. Seven days before expiry the creator gets a notice-level Desk item. An expired key gets 401 `key_expired` |
| Revoke | Takes effect on the next request. `revoked_at` and `revoked_by` are set. Open webhooks of the key stop; open streams close within 5 s, because the stream checks the key at every heartbeat. The operator user is deactivated (`status = 'deactivated'`) and keeps its name, so history still reads correctly |
| Last used | `last_used_at` and `last_ip` are updated on each accepted request, at most once per minute per key, to save writes |
| Audit | One `org_api_log` row for **every** call, including refusals (401 after the key is identified, 403, 404, 409, 422, 429). The row is written before the handler and its status filled in `onSend` (the same pattern as `logApiRequest`). Events `OrgApiKeyCreated`, `OrgApiKeyChanged` and `OrgApiKeyRevoked` (new, org scope, owner and admin audience) carry who, name, prefix, scopes and projects, never the secret or the hash. The web page shows the audit per key |
| IP allow list | Optional, exact addresses or CIDR. A request from another address gets 403 `ip_not_allowed`, as in blog keys |

### 3.3 The operator user (new)

- Created in the same transaction as the key. `display_name` = `<key name> (API key)`. The email is the synthetic `key-<keyId>@operators.invalid`, which satisfies the unique index and can never receive mail. The password hash column holds a fixed marker that no real hash can match.
- `users.kind` is an existing column (`'user' | 'super_admin'`, read in `auth/guards.ts`, `auth/sessions.ts`, `browser-gateway/visibility.ts`, `queries/me.ts` and typed in `packages/shared/src/authz/index.ts`). API-2 adds the value `'operator'`: it widens the CHECK constraint and the shared type to `'user' | 'super_admin' | 'operator'`. All existing `super_admin` checks stay as they are; an operator is never a super admin.
- `users.kind = 'operator'` is refused, without saying why, by: sign-in (password, passkey, magic links), password reset, invitations, passkey registration (`commands/passkeys.ts`), 2FA setup, device pairing and `createSession`. A unit test calls each one with an operator user.
- Organization membership role: **`member`**, always. The API never offers an operation that changes it. `orgRoleOf` therefore never returns owner or admin for a key, so every `requireOwner`, `isOrgManager` and `role !== 'owner'` check in a command refuses it.
- Event actor: `{ kind: 'user', id: operatorUserId }` (the existing `ActorKind`, no new kind). The web shows a small "API key" badge next to names of users with `kind = 'operator'`. A new actor kind would touch every visibility path for nothing.
- Mail and notifications are never sent to an operator user. The mailer and the push sender skip `kind = 'operator'`.

### 3.4 Request authentication (shared module, new `apps/server/src/api-keys/core.ts`)

`authenticateOrgKey(ctx, req, reply, op)` runs these steps in this order:

1. `Authorization: Bearer gwo_…` present, else 401 `invalid_key`.
2. A `gwk_` key gets 401 `wrong_key_kind`, with the message "blog keys work only on /api/v1/blog and /api/v1/social". It works the other way round too: a `gwo_` key on the blog routes gets the same code.
3. Look up by hash: none → 401 `invalid_key`; revoked → 401 `key_revoked`; expired → 401 `key_expired`.
4. IP allow list → 403 `ip_not_allowed`.
5. Organization not operational (suspended or cancelled, `isOrgOperational`) → 403 `org_not_active`.
6. Scope: `op.scope` is in the key's effective scopes (section 4.2) → else 403 `insufficient_scope`, with `details.required`.
7. Project: when the route has a project, card, Desk item or backlog item, its project is one of `project_ids` → else **404** (`card_not_found`, etc.). It is never 403, so a key cannot probe for ids.
8. Rate limits (section 7.1) → 429.
9. Idempotency (section 7.3) for writes.
10. Audit row, then the handler runs with `{ key, operator: SessionUser of the operator user }`.

`commands/blog-keys.ts` keeps its exports and calls the shared parts: `parseBearer(prefix)`, `lookupKey`, `checkLife`, `checkIp`, `checkScopes`, `countWindow`, `writeAuditRow`. API-2 moves the code. Blog behaviour must stay byte-for-byte the same, and the existing blog key tests must pass unchanged.

## 4. Scopes

### 4.1 The scope list

| Scope | Grants | Implies |
| --- | --- | --- |
| `projects:read` | List and read the key's projects | – |
| `board:read` | Board, card lists, card detail with fields, thread, handoffs and diff | – |
| `desk:read` | Desk items, history | – |
| `backlog:read` | Backlog items and their links | – |
| `ci:read` | CI status and CI runs | – |
| `deploy:read` | Environment status and deploy runs | – |
| `ada:read` | Ada's daily report and "Decided for you" | – |
| `cards:write` | Create, update (including the repository), move, start and cancel cards | `board:read` |
| `cards:comment` | Comment on a card | `board:read` |
| `desk:answer:environment` | Answer, resolve or dismiss **environment** Desk items (section 5.3) that pass the never-list | `desk:read` |
| `desk:answer:all` | Answer, resolve or dismiss **any** Desk item that passes the never-list | `desk:answer:environment`, `desk:read` |
| `backlog:write` | Add, edit, drop, park and link backlog items | `backlog:read` |
| `ada:chat` | Chat with Ada in the key's own thread and ask her to act | `ada:read` |
| `regression:run` | Start a regression run | `ci:read` |
| `deploy:test` | Ask for a deploy to a non-production environment | `deploy:read` |
| `events:subscribe` | Event replay, the stream and webhook subscriptions. Each event family also needs its read scope (section 6.2) | – |

Implications are computed in one place, `effectiveScopes(scopes)` (new, shared), like `blog:write` → `blog:read` today. There is no `*` or admin scope.

### 4.2 Operation-to-scope map

Every operation is in section 8 with its full shape. This is the map (test plan point 2: no operation without a scope, no scope without an operation).

| Scope | Operations |
| --- | --- |
| *(any valid key)* | `GET /me` |
| `projects:read` | `GET /projects`, `GET /projects/{projectId}` |
| `board:read` | `GET /projects/{projectId}/board`, `GET /projects/{projectId}/cards`, `GET /cards/{card}`, `GET /cards/{card}/thread`, `GET /cards/{card}/handoffs`, `GET /cards/{card}/diff` |
| `desk:read` | `GET /desk`, `GET /desk/history`, `GET /desk/{itemId}` |
| `backlog:read` | `GET /projects/{projectId}/backlog`, `GET /backlog/{itemId}` |
| `ci:read` | `GET /projects/{projectId}/ci`, `GET /projects/{projectId}/ci/runs` |
| `deploy:read` | `GET /projects/{projectId}/environments`, `GET /projects/{projectId}/deploys` |
| `ada:read` | `GET /ada/report`, `GET /ada/decided-for-you` |
| `cards:write` | `POST /cards`, `PATCH /cards/{card}`, `POST /cards/{card}/move`, `POST /cards/{card}/start`, `POST /cards/{card}/cancel` |
| `cards:comment` | `POST /cards/{card}/comments` |
| `desk:answer:environment` | `POST /desk/{itemId}/answer`, `POST /desk/{itemId}/resolve`, `POST /desk/{itemId}/dismiss`, for environment items only |
| `desk:answer:all` | The same three, for every item that passes the never-list |
| `backlog:write` | `POST /projects/{projectId}/backlog`, `PATCH /backlog/{itemId}`, `POST /backlog/{itemId}/drop`, `POST /backlog/{itemId}/park`, `POST /backlog/{itemId}/unpark`, `POST /backlog/{itemId}/links`, `DELETE /backlog/{itemId}/links/{cardId}` |
| `ada:chat` | `POST /ada/messages`, `GET /ada/messages` |
| `regression:run` | `POST /projects/{projectId}/regression-runs` |
| `deploy:test` | `POST /projects/{projectId}/test-deploys` |
| `events:subscribe` | `GET /events`, `GET /events/stream`, `GET/POST /webhooks`, `GET/PATCH/DELETE /webhooks/{id}`, `POST /webhooks/{id}/rotate-secret`, `POST /webhooks/{id}/ping`, `GET /webhooks/{id}/deliveries` |

## 5. The never-list: what no key can ever do

**A key is a named operator, never the owner.** It acts as its operator user, an organization Member. Nothing a key sends can change that: there is no header, field or scope for it.

### 5.1 The list

Built: see `docs/API.md`, "Writes: idempotency keys and the never-list".

No scope reaches these, including `desk:answer:all`. Each is refused with 403 `never_by_key`, `details.reason` = the code in the first column, and the message "Only the owner can do this, in Guildwise" (plus where).

| Code | Never by a key | How it is enforced |
| --- | --- | --- |
| `owner_reserved` | Every **owner-reserved** matter (`OWNER_RESERVED_KEYS`, all 14: `completion_action`, `manual_qa`, `finalize_merge`, `outbound`, `production_deploy`, `devops_destructive`, `budget_paused`, `definition_approval`, `taste_rules`, `vault_conflict`, `repo_create`, `mass_cancel`, `working_branch`, `release_publish`). This holds **at every involvement level and whatever is delegated to Ada**: a delegation to Ada (`policy.delegated`, an involvement switch at "Ada decides", an order's `covers`) is never a delegation to a key | Gate: `reservedKeyOfDesk(kind, subkind) !== null` → refuse. Card fields: `completionAction` cannot be written. `mass_cancel`: a cancel that would close more than 3 cards (with children), or a 4th cancel by the same key within 1 hour, is refused. `finalize_merge`: no move into the finalize or done stage |
| `involvement_owner` | Every decision the owner keeps **at his involvement level** (GW2-07): the kinds whose switch is "Ask me" among design approval, hiring and new roles, release steps (recipes), release to test, release to production, sensitive code (if built). Also everything on GW2-07's "Always yours" list (`HARD_NEVER`: CEO policy and settings, members, security, billing, secrets, widening agent permissions, MCP grants, project deletion, DevOps firing, budget raise or override) | Gate: `involvementKindOfDesk(item)` (new; it reads `involvementSwitch(orgId, kind)` once GWP-416..419 build it; until then every switch reads as "Ask me", which is Hands-on). No route exists for any `HARD_NEVER` class |
| `recipe_approval` | **Recipe approvals**: approving or rejecting a delivery recipe (`approveRecipe`, `/projects/:id/delivery/approve` and `/reject`), CI check approvals and grants (`/ci-checks/:repoId/approve`, `/grants`), test-service egress (`RecipeApproval`), and the Desk sub-kind `recipe_approval` | No route. Gate: sub-kind in `KEY_NEVER_SUBKINDS` |
| `security_approval` | **Security approvals**: every Desk item at level `grant` (`devops`, `workstation_hold`, `workstation_local_step`, `grant_request`, CEO permission, governance gate, definitions, pack assignment, standing orders, playbook workstation, feature override, suspicious role), every `STEP_UP_APPROVALS` sub-kind, every `secret_access` item, Ada's `ceo/permissions` answers, keys, members, passkeys, 2FA, provider keys and secrets | Gate: level reason `grant`/`secret_access`/`step_up`. No route |
| `passkey_level` | **Every Desk item whose level is "Needs your passkey"** (`deskLevelOf(...).level === 'passkey'`): merges, releases and deploys, secrets and access, grants, spending, deletion, untrusted tools, unlisted and unreadable items | Gate, first check. A `passkey` field in any body is refused with 400 `passkey_not_accepted`. No route issues a passkey challenge to a key |
| `plan_approval` | **Plan approvals**, although they are routine for a person: `approval_step` (design gate and owner approval), phase proposals, topics, needs-split, taste rules, project-skills review, pack review | Gate: level reason `plan` |
| `ada_authority` | Anything that teaches or steers Ada as the owner does: corrections and undo (`/ceo/corrections`, `/ceo/actions/:id/undo`), memories, standing orders, the CEO policy, involvement, hand-overs, pausing Ada, an owner turn or an inline confirmation | No route. Desk answers by a key are always ledger scope `decision`; `standing_order` and `remember` are not in the API's body. Ada chat is a wake with `untrusted: true`, never an `owner` origin |
| `production` | Any deploy to a target marked `production`, releasing a queued run (`releaseFromQueue`), rollback (`requestRollback`), publishing a release | `POST /test-deploys` refuses before calling `requestDeployRun` when any resolved target of the environment is production. No route for the rest |
| `budget_extension` | Giving a stuck card more attempts or budget (`stop_loss`, `tester_loop` extension answers, `size_exception`) | Gate: sub-kind in `KEY_NEVER_SUBKINDS` (spending-like, although `stop_loss` is a routine question for a person) |
| `card_governance` | Changing a card's completion action, decision policy, design-gate switch, owner, risk tier or manual QA. Any card in a project outside the key's `project_ids` | `PATCH /cards` body has no such fields; those keys are rejected with 403 `never_by_key`. Project check → 404 |

### 5.2 The gate (new, pure, `packages/shared/src/public-api/never.ts`)

```ts
export type NeverReason = 'owner_reserved' | 'involvement_owner' | 'recipe_approval' | 'security_approval'
  | 'passkey_level' | 'plan_approval' | 'budget_extension' | 'not_environment';
export interface KeyDeskFacts extends DeskLevelFacts { ownerKeeps: (kind: InvolvementKind) => boolean }
/** null = the key may try (the command's own permission check still runs); otherwise why not. */
export function keyMayCloseDeskItem(f: KeyDeskFacts, scopes: ReadonlySet<ApiScope>): NeverReason | null {
  const lvl = deskLevelOf(f);
  if (lvl.level === 'passkey') return lvl.reason === 'grant' || lvl.reason === 'secret_access' || lvl.reason === 'step_up'
    ? 'security_approval' : 'passkey_level';
  if (reservedKeyOfDesk(String(f.kind), f.subkind as string | null)) return 'owner_reserved';
  if (lvl.reason === 'plan') return 'plan_approval';
  if (lvl.reason === 'trusted_tool') return 'security_approval';          // tool installs run on the owner's computers
  if (KEY_NEVER_SUBKINDS.has(String(f.subkind))) return reasonOfNeverSubkind(String(f.subkind));
  const kind = involvementKindOfDesk(f.kind, f.subkind);
  if (kind && OWNER_DECISION_KINDS.has(kind) && f.ownerKeeps(kind)) return 'involvement_owner';
  if (!scopes.has('desk:answer:all') && !ENVIRONMENT_DESK_SUBKINDS.has(String(f.subkind))) return 'not_environment';
  return null;
}
```

- `KEY_NEVER_SUBKINDS` = `recipe_approval`, `stop_loss`, `tester_loop`, `size_exception`, `approval_step`, `ceo_decision`, `ceo_recommendation`, `manual_qa`, `workstation_hold`.
- `OWNER_DECISION_KINDS` = `design_approval`, `hiring`, `recipe_approval`, `release_test`, `release_production`, `sensitive_code`.
- `ENVIRONMENT_DESK_SUBKINDS` = `DESK_SUBKIND.environmentProblem`, `testEnvironment`, `runStopTimeout`, `handoffCheckBroken`.
- `not_environment` is answered as 403 `insufficient_scope`, not `never_by_key`.

The route calls the gate with facts read from the **server's own row** (`SELECT … FROM desk_items` inside the command's transaction, as `deskLevelOf` requires). Then it calls the unchanged `answerDeskItem`, `resolveDeskItem` or `dismissDeskItem` with the operator user. Their own checks (`canAnswerItem`, `already_answered`, `wrong_kind`, `use_qa_actions`) still apply.

**Desk reads say it too.** Each item in `GET /desk` carries `keyMayAct: boolean` and `keyRefusal: NeverReason | null`, worked out by the same gate. A client never needs to guess.

### 5.3 Proof (test plan point 3)

A table-driven unit test (API-2) runs `keyMayCloseDeskItem` for **every** sub-kind in `DESK_SUBKIND_LEVEL` × every scope set (`{desk:answer:environment}`, `{desk:answer:all}`, all scopes) × involvement Hands-off / Check-ins / Hands-on × "Go with your recommendations" on and off. It asserts:

- (a) every passkey-level sub-kind is refused;
- (b) every sub-kind with a reserved key is refused, also when that key is in `delegated`;
- (c) `recipe_approval`, grant, step-up and plan sub-kinds are refused. Note: the Desk sub-kind `recipe_approval` is a passkey-level grant, so the gate returns `security_approval` for it (details.reason), not `recipe_approval`; `recipe_approval` is returned for the recipe routes and `KEY_NEVER_SUBKINDS` fallbacks. The matrix and the E2E test expect `security_approval` there;
- (d) only environment sub-kinds pass with `desk:answer:environment`.

A route test (API-4) proves the route calls the gate before the command, using a spy command that must never be reached. The end-to-end test (API-6) does it over HTTP (section 13).

## 6. Events out

### 6.1 Choice: webhooks and a stream, from one source

| | Signed webhooks | Stream (SSE) + replay |
| --- | --- | --- |
| For | Servers with a public HTTPS address (integrations, chat bots) | Command-line tools, scripts behind NAT, a phone app in the foreground, tests |
| Delivery | Push, retried for about 44 h | The client pulls; resume with `Last-Event-ID` |
| Ordering | By `seq` per subscription while healthy; a failed delivery does not block later ones, so receivers order by `seq` | Strict `seq` order |

Both read the **event store** (`StoredEvent.seq`, global and strictly increasing). Both filter with the existing visibility rule for the operator user (`EVENT_VISIBILITY_SQL`, `replayVisible` in `browser-gateway/visibility.ts`). Both map internal events to public events with **one** pure mapper, `toPublicEvent(e)` (new, shared). An internal event with no public mapping is not sent. Internal payloads never leave the server, and `redactPayload` rules apply on top.

### 6.2 Public events and payloads

Envelope (every event, stream and webhook alike):

```json
{ "id": "evt_1042", "seq": 1042, "type": "card.moved", "apiVersion": "v1",
  "occurredAt": "2026-12-20T09:30:00.000Z", "orgId": "…", "projectId": "…",
  "subject": { "kind": "card", "id": "…", "ref": "GWP-12" },
  "actor": { "kind": "agent", "name": "Frances" },
  "data": { "fromStage": "build", "toStage": "review", "status": "queued" } }
```

Events are **thin**: ids, refs, states and short titles, never bodies of comments, answers or diffs. A receiver that needs the text reads it with its own key, which runs the scope and project check again. `actor.kind` is one of `owner`, `person`, `agent`, `ada`, `key`, `system`. `actor.name` is the display name.

| Family (read scope) | Type | Internal source (event names checked in `packages/shared/src/events`) | `data` |
| --- | --- | --- | --- |
| Card (`board:read`) | `card.created` | `CardCreated` | `title`, `stage`, `status`, `repoId` |
| | `card.updated` | `CardUpdated`, `CardRehomed`, `CardSpecified` | `fields: string[]` (names only) |
| | `card.moved` | `CardMovedByManager`, `CardClaimed`, `CardReopened`, the workflow's stage changes | `fromStage`, `toStage`, `status` |
| | `card.blocked` / `card.unblocked` | `QuestionMadeBlocking` / `QuestionAnswered` (unblocked cards) | `deskItemId` |
| | `card.commented` | `ThreadMessagePosted` kind `comment` | `messageId`, `authorName` |
| | `card.handoff` | `ThreadMessagePosted` kind `handoff` | `messageId`, `stage`, `outcome` |
| | `card.done` / `card.cancelled` | `CardFinalized` / `CardCancelled` | `landed` (commit or PR URL) / `reason` (first 200 chars) |
| Desk (`desk:read`) | `desk.item_opened` | `DeskItemCreated`, `QuestionRaised` | `itemId`, `kind`, `subkind`, `level`, `title`, `keyMayAct` |
| | `desk.item_closed` | `QuestionAnswered`, `DeskItemResolved` | `itemId`, `resolution`, `by` (name) |
| CI (`ci:read`) | `ci.run_started` / `ci.run_finished` | `CiRunStarted` / `CiRunFinished` | `runId`, `repoId`, `commit`, `status` (`passed`/`failed`/`error`) |
| Deploy (`deploy:read`) | `deploy.requested`, `deploy.waiting_release`, `deploy.started`, `deploy.finished` | `DeployRunRequested`, `DeployRunQueued`/`DeployRunCiWaiting`, `DeployRunStarted`, `DeployRunFinished`/`DeployRunRefused`/`DeployRunCancelled` | `runId`, `env`, `production`, `commit`, `status`, `waitingFor` |
| Ada (`ada:read`) | `ada.decision` | `CeoActionTaken`, `CeoDecisionRecorded`, `CeoActionUndone` | `actionId`, `class`, `verdict`, `summary`, `undoable` |
| | `ada.report_posted` | the `ceo_report` Desk item | `itemId`, `date` |
| Ada (`ada:chat`) | `ada.message` | `ThreadMessagePosted` in **this key's** Ada thread | `messageId`, `authorName` |
| (any) | `ping` | `POST /webhooks/{id}/ping` | `{}` |

API-5 fixes the complete mapping in the mapper table, including the workflow's stage-change events. A unit test asserts that every public type has at least one mapped internal event.

### 6.3 Replay and stream

- `GET /api/v1/events?after=<seq>&types=card.*,desk.*&projectId=&limit=` returns `{ data: Event[], nextCursor }`. Here `nextCursor` is the last `seq` as a string, `limit` defaults to 100 with a maximum of 500, and events older than **7 days** are not served. An `after` older than that gets 410 `replay_window_passed` with `details.oldestSeq`.
- `GET /api/v1/events/stream?types=…` sends `text/event-stream`, one SSE message per event (`id: <seq>`, `event: <type>`, `data: <envelope>`). Resume uses `Last-Event-ID` or `?after=`. A heartbeat comment is sent every 25 s, and the key is checked again at each heartbeat. The server closes the stream after 1 h, and the client reconnects with its last id. At most **2** concurrent streams per key; a third gets 429 `too_many_streams`. Live events come from the same in-process event feed the browser gateway uses (`ctx.store` subscription), with the store as the replay source.

### 6.4 Webhooks

Subscription: `POST /api/v1/webhooks` with `{ url, types: string[], projectIds?: uuid[], description? }`. The response is the subscription plus `secret` (`whsec_` + 32 random bytes base64url), **shown once**. It is stored sealed (`secret_enc`, sealed and opened like automation webhook secrets with `decryptSecret`). The URL is checked by `assertWebhookUrl`: https only (http only with `webhookAllowPrivate`), no credentials, no private host. At each delivery `assertResolvesPublic` checks it again. At most 10 subscriptions per key.

Data (new, API-5):

```sql
CREATE TABLE api_webhooks (id uuid PRIMARY KEY, org_id uuid NOT NULL, key_id uuid NOT NULL, url text NOT NULL,
  types text[] NOT NULL, project_ids uuid[] NOT NULL DEFAULT '{}', secret_enc text NOT NULL,
  previous_secret_enc text, previous_until timestamptz, status text NOT NULL CHECK (status IN ('active','disabled')),
  disabled_reason text, last_seq bigint NOT NULL, created_at timestamptz NOT NULL);
CREATE TABLE api_webhook_deliveries (id uuid PRIMARY KEY, webhook_id uuid NOT NULL, seq bigint NOT NULL, type text NOT NULL,
  attempts int NOT NULL DEFAULT 0, next_attempt_at timestamptz, status text NOT NULL CHECK (status IN ('pending','delivered','failed')),
  last_http_status int, last_error text, created_at timestamptz NOT NULL, delivered_at timestamptz, UNIQUE (webhook_id, seq));
```

A server job (new, in the existing scheduler loop) tails the store after `last_seq`. For each event that maps, is visible to the operator and matches `types` and `projectIds`, it writes a delivery row. `last_seq` moves forward only in the same transaction.

**Request** (generalise `postWebhook` into `postSignedJson(ctx, url, headers, body)` and reuse it):

```
POST <url>
content-type: application/json
user-agent: GuildwiseHQ-Webhook/1
x-guildwise-event: card.moved
x-guildwise-delivery: <delivery uuid>
x-guildwise-timestamp: 1766224800
x-guildwise-signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Redirects are not followed, and each try has a 10 s timeout.

**Verification** (what the guide shows, test plan point 4): take the raw body bytes as received. Compute HMAC-SHA256 over `timestamp + "." + body`, with the subscription's webhook secret as the HMAC key. Hex-encode the result and compare with every `sha256=` value in the header, in constant time. Reject a request whose timestamp is more than 300 s away from your clock. Drop a repeated `x-guildwise-delivery`. Worked example, checked on 2026-12-20 with both `openssl dgst -sha256 -hmac` and Node `crypto.createHmac`:

- HMAC key (a made-up example value): the string `whsec_example_do_not_use`
- timestamp header: `1766224800`
- raw body: `{"id":"evt_1042","seq":1042,"type":"card.moved","apiVersion":"v1"}`
- signed message: `1766224800.{"id":"evt_1042","seq":1042,"type":"card.moved","apiVersion":"v1"}`
- expected header value: `sha256=2182aa68cff56b1d56bd8982aef574439b89c579751666f270b4a8e5be1f82d3`

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
export function verify(secret, rawBody, headers, nowSec = Math.floor(Date.now() / 1000)) {
  const ts = headers['x-guildwise-timestamp'];
  if (!ts || Math.abs(nowSec - Number(ts)) > 300) return false;
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')}`);
  return String(headers['x-guildwise-signature'] ?? '').split(',').map((s) => Buffer.from(s.trim()))
    .some((got) => got.length === want.length && timingSafeEqual(got, want));
}
```

**Secret rotation.** `POST /webhooks/{id}/rotate-secret` returns a new secret, shown once. For 24 h the header carries both values, comma-separated: `sha256=<new>, sha256=<old>`.

**Retries and back-off.** Up to **8** tries: at once, then after 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h (about 44 h in all). Each wait has ±10 % jitter. A try is retried after a network error, a timeout, 408, 429 (`Retry-After` is honoured, capped at 1 h) or 5xx. Any other 4xx is final for that delivery. 410 Gone disables the subscription at once. The existing `isRetryableStatus` is reused, with 410 added for this caller only. When no delivery succeeds for 72 h, or 50 deliveries in a row fail, the subscription is set to `disabled`. Its creator then gets a notice-level Desk item, "Webhook <url> was switched off after failing since …". `PATCH /webhooks/{id} {status:'active'}` switches it on again, and deliveries resume from its `last_seq` within the 7-day window. Delivery rows are kept 7 days.

**Ordering and replay.** One delivery is in flight per subscription, sent in `seq` order. A delivery that is waiting to retry does not hold back later ones. Receivers must therefore use `seq`: per subject, ignore an event whose `seq` is not higher than the last one processed. Missed events can always be read with `GET /events?after=<last seq>` (7 days). `GET /webhooks/{id}/deliveries` lists the tries with status and HTTP code, and never shows the body.

## 7. Limits, pagination, idempotency

### 7.1 Rate limits (per key, counted from `org_api_log`, sliding windows)

| Class | Limit | Applies to |
| --- | --- | --- |
| `read` | 120 per minute | every GET, except the stream |
| `write` | 30 per minute **and** 500 per hour | every POST/PATCH/DELETE |
| `ada` | 20 per hour (on top of `write`); Ada's own `maxWakesPerHour` still applies | `POST /ada/messages` |
| `run` | 6 per hour (on top of `write`) | `POST /regression-runs`, `POST /test-deploys` |
| `stream` | 2 concurrent | `GET /events/stream` |
| organization ceiling | all keys together: 600 reads and 120 writes per minute | everything |
| bad keys | 20 failed authentications per minute per IP | 401 before the key is known (with `@fastify/rate-limit`, already in `app.ts`, keyed by IP for this prefix) |

Every response carries the headers of the class it counted in: `RateLimit-Limit: 120`, `RateLimit-Remaining: 87`, `RateLimit-Reset: 23` (seconds until a slot frees) and `RateLimit-Policy: 120;w=60`. When a limit is reached, the response is **429** with `Retry-After: <seconds>` and

```json
{ "error": { "code": "rate_limited", "message": "at most 30 writes per minute per key",
  "details": { "limit": "writes_per_minute", "retryAfterSeconds": 12 } } }
```

A 429 is audited. It does not count towards the limits and does not touch the idempotency store.

### 7.2 Cursor pagination (every list)

- Query: `?limit=` (default 50, maximum 200; events default 100, maximum 500) and `?cursor=`. Response: `{ "data": [...], "nextCursor": "…" | null }`. `null` means the end.
- The cursor is opaque: base64url of `{ v: 1, sort: [<last sort value>, <last id>], q: <sha256 of the normalised filters, first 16 hex> }`. The list is keyset-paged on `(sort, id)`, so inserts never repeat or skip rows. A cursor used with other filters, or one that cannot be read, gets 400 `invalid_cursor`. Cursors do not expire; events use the plain `seq`.
- Sort per list: cards `updated_at desc, id`; thread `created_at asc, id`; Desk `created_at desc, id`; backlog `created_at desc, id`; CI and deploy runs `created_at desc, id`; decisions `at desc, id`; deliveries `created_at desc, id`.
- The board (`GET /projects/{id}/board`) returns its columns with at most 50 cards each. A column with more carries `nextCursor`, which is continued through `GET /projects/{id}/cards?stage=<column>&cursor=`.
- Paging is done by a small helper `keysetPage(db, baseSql, params, sort, cursor, limit)` (new, API-2). Today's queries (`listDesk`, `listBacklog`, `searchCards`, `listCiRuns`, `listDeployRuns`, `listActions`, thread messages) gain an optional `{ after, limit }` and keep their current callers unchanged.

### 7.3 Idempotency keys (every write)

Built: see `docs/API.md`, "Writes: idempotency keys and the never-list".

- Header `Idempotency-Key`: 1 to 128 characters from `[A-Za-z0-9_.:-]`. It is **required** on every POST, PATCH and DELETE; without it the response is 400 `idempotency_key_required`. Webhook ping and rotate are no exception.
- Store (new): `api_idempotency(key_id, idem_key, request_hash, state 'in_flight'|'done', response_status, response_body jsonb, created_at, expires_at, PRIMARY KEY (key_id, idem_key))`. `request_hash` = sha256 of method, route template, path parameters and the canonical JSON body. The row is inserted with `in_flight` before the handler runs and finished in `onSend`.
- Kept **24 hours** after the first request. The sweep deletes expired rows.
- **Replay** with the same key and the same request returns the stored status and body byte for byte, with `Idempotent-Replayed: true`. Nothing runs again and the rate limits do not count it. It is audited as a replay.
- Same key, different request: 422 `idempotency_key_reused`.
- Same key while the first is still running: 409 `idempotency_in_progress` with `Retry-After: 1`.
- Stored responses: 2xx and 4xx (except 401, 429 and 409 `idempotency_in_progress`). A 5xx deletes the row, so a retry runs again. The commands are transactional, so a 5xx left nothing half done.
- The server already deduplicates some writes (blog slugs, `createCiFixCard`, hook idempotency). The idempotency key sits in front of them and does not replace them.

### 7.4 Errors

Errors use the app's body: `{ "error": { "code", "message", "details"? } }` (`errors.ts`, `HttpError`). These codes are common to every operation and are not repeated in section 8:

- 400 `validation_error`, `invalid_cursor`, `idempotency_key_required`, `passkey_not_accepted`;
- 401 `invalid_key`, `wrong_key_kind`, `key_revoked`, `key_expired`;
- 403 `ip_not_allowed`, `org_not_active`, `insufficient_scope`, `never_by_key`;
- 404 `not_found` (and the specific `*_not_found`);
- 409 `idempotency_in_progress`, `concurrency_conflict`;
- 422 `idempotency_key_reused`;
- 429 `rate_limited`;
- 503 `unavailable`.

The codes a command already raises (`already_answered`, `wrong_kind`, `project_archived`, `use_qa_actions`, …) pass through unchanged.

## 8. Resources and operations

All paths are under `/api/v1`. `{card}` is a card id or its ref (`GWP-12`); a ref is resolved inside the key's projects only. Shapes are named by their zod schema in `packages/shared/src/public-api/` (new). Public DTOs are **projections** of today's DTOs (`toCardDto`, `getDeskDto`, `toRunDto`, …): only the listed fields, so internal fields can change without breaking v1. Every write calls the command as the operator user and marks its text as outside content (section 10).

### 8.1 Reads

| Operation | Method, path | Request | Response (200) | Scope | Errors besides 7.4 | Reuses (unchanged unless noted) |
| --- | --- | --- | --- | --- | --- | --- |
| Who am I | GET `/me` | – | `{ key: { id, name, prefix, scopes, effectiveScopes, projectIds, cardAccess, expiresAt }, operator: { id, name }, limits }` | any | – | `authenticateOrgKey` (new) |
| List projects | GET `/projects` | `cursor, limit` | `{ data: ProjectSummary[], nextCursor }`; `ProjectSummary = { id, key, name, status, workingBranch, repos: [{id,name}] }` | `projects:read` | – | `listProjects` (`queries/misc.ts`), filtered to `project_ids` |
| Get project | GET `/projects/{projectId}` | – | `ProjectSummary & { phases, board: { stages } }` | `projects:read` | `project_not_found` | handler of `GET /api/projects/:id` (`routes/projects.ts`), `loadVisibleProject` |
| Board | GET `/projects/{projectId}/board` | `phaseId?` | `{ columns: [{ stage, label, cards: CardSummary[], nextCursor }] }`; `CardSummary = { id, ref, title, status, stage, priority, repoId, assignee, blocked, updatedAt }` | `board:read` | `project_not_found` | `getBoard` (`queries/cards.ts`) |
| List cards | GET `/projects/{projectId}/cards` | `status?, stage?, q?, cursor, limit` | `{ data: CardSummary[], nextCursor }` | `board:read` | `project_not_found` | `getBoard` / `searchCards` / `getArchive` (`queries/cards.ts`) + `keysetPage` |
| Get card | GET `/cards/{card}` | – | `Card = CardSummary & { description, requirements, acceptanceCriteria, affectedAreas, constraints, testPlan, type, riskTier, completionAction (read-only), groupId, dependencies, blockers, branch, pullRequestUrl, createdBy, createdAt, outsideContent: { fields, title } }` | `board:read` | `card_not_found` | `getCardDetail` (`queries/cards.ts`) |
| Card thread | GET `/cards/{card}/thread` | `cursor, limit, kind?` | `{ data: ThreadMessage[], nextCursor }`; `ThreadMessage = { id, kind, authorKind, authorName, body, createdAt, outside: boolean }` | `board:read` | `card_not_found` | thread query of `GET /api/threads/:id/messages` (`routes/threads.ts`) |
| Card handoffs | GET `/cards/{card}/handoffs` | `cursor, limit` | `{ data: Handoff[], nextCursor }`; `Handoff = { id, stage, outcome, by, note, createdAt }` | `board:read` | `card_not_found` | same thread query, `kind = 'handoff'` |
| Card diff | GET `/cards/{card}/diff` | `format=unified\|stat` | `{ base, head, files: [{ path, additions, deletions, patch? }] }` | `board:read` | `card_not_found`, `no_branch` | `cardDiff` (`commands/approval.ts`) |
| Desk | GET `/desk` | `projectId?, status=open\|closed, cursor, limit` | `{ data: DeskItem[], nextCursor }`; `DeskItem = { id, kind, subkind, title, body, options, level, levelReason, cardRef, projectId, createdAt, status, keyMayAct, keyRefusal }` | `desk:read` | – | `listDesk` (`queries/desk.ts`) + `keyMayCloseDeskItem` |
| Desk item | GET `/desk/{itemId}` | – | `DeskItem` | `desk:read` | `desk_item_not_found` | `getDeskDto` (`queries/desk.ts`) |
| Desk history | GET `/desk/history` | `cursor, limit` | `{ data: DeskItem[], nextCursor }` | `desk:read` | – | `listDeskHistory` (`queries/desk.ts`) |
| Backlog | GET `/projects/{projectId}/backlog` | `status=open\|parked\|done\|dropped, cursor, limit` | `{ data: BacklogItem[], nextCursor }`; `BacklogItem = { id, title, description, status, priority, tags, flagged, source, linkedCards: [{id, ref, status}], createdAt }` | `backlog:read` | `project_not_found` | `listBacklog` (`commands/backlog.ts`) |
| Backlog item | GET `/backlog/{itemId}` | – | `BacklogItem` | `backlog:read` | `backlog_item_not_found` | `getBacklogItem`, `linkedCardsOf` |
| CI status | GET `/projects/{projectId}/ci` | – | `{ repos: [{ repoId, name, latest: { runId, commit, status, finishedAt } \| null }], environments: [{ env, ciStatus }] }` | `ci:read` | `project_not_found` | handler of `GET /api/projects/:id/ci-checks`, `latestCiRunsByPath`, `latestCiResult` (`delivery/ci-runs.ts`) |
| CI runs | GET `/projects/{projectId}/ci/runs` | `repoId?, cursor, limit` | `{ data: CiRun[], nextCursor }` | `ci:read` | – | `listCiRuns` |
| Environments | GET `/projects/{projectId}/environments` | – | `{ data: [{ env, production, live: { commit, at }, health, releasedBy }] }` | `deploy:read` | – | `environmentsStatus` (`routes/delivery.ts`) |
| Deploy runs | GET `/projects/{projectId}/deploys` | `env?, cursor, limit` | `{ data: DeployRun[], nextCursor }`; `DeployRun = { id, env, production, commit, status, waitingFor, requestedBy, createdAt, finishedAt }` | `deploy:read` | – | `listDeployRuns`, `toRunDto` (`delivery/runs.ts`, `delivery/queries.ts`) |
| Ada's report | GET `/ada/report` | `date?` (default latest) | `{ date, needsYou: [...], decidedForYou: Decision[], handledByTheTeam: [...] }` | `ada:read` | `report_not_found` | the `ceo_report` Desk item written by `postCeoReport` (`ceo/report.ts`) |
| Decided for you | GET `/ada/decided-for-you` | `since?, cursor, limit` | `{ data: Decision[], nextCursor }`; `Decision = { id, what, why, how, undoable, correctable, cantBeUndone, showChangeUrl, at }` | `ada:read` | – | `listActions` (`queries/ceo.ts`), the same rows as the report section. **Read-only**: correcting and undoing stay the owner's (5.1 `ada_authority`) |
| Ada chat (read) | GET `/ada/messages` | `cursor, limit` | `{ data: ThreadMessage[], nextCursor }` | `ada:chat` | – | thread query on the key's own Ada thread |

Reads that return text written by others (card fields, thread, Desk bodies) return it as stored. The `outside` and `outsideContent` flags tell the client which parts came from outside.

### 8.2 Writes (all need `Idempotency-Key`)

Built: card create and update and card comments, see `docs/api/v1-cards-and-comments.md`. The built Desk answer and
backlog writes are documented in `docs/API.md` (sections "Desk answers" and "Backlog changes").

Built (regression and test-deploy starts): see `docs/api/v1-regression-and-test-deploys.md`.

| Operation | Method, path | Request | Response | Scope | Errors besides 7.4 | Reuses |
| --- | --- | --- | --- | --- | --- | --- |
| Create card | POST `/cards` | `{ projectId, title, description?, requirements?, acceptanceCriteria?, type?, priority?, repoId?, specify?: boolean, backlogItemIds?: uuid[] }` (a subset of `CreateCardRequestSchema`) | 201 `{ card: Card, specified: boolean, missing?: string[] }` | `cards:write` | `project_not_found`, `repo_not_found`, `project_archived` | `createCard` (`commands/cards.ts`). The repository is chosen with `repoId`, validated by the command (`card-repo.ts`). It writes `card_untrusted` (section 10). `linkBacklogItemsIn` when `backlogItemIds` is given |
| Update card | PATCH `/cards/{card}` | `{ title?, description?, requirements?, acceptanceCriteria?, priority?, repoId? }`. `completionAction`, `decisionPolicy`, `designGate`, `ownerUserId` and `risk` → 403 `never_by_key` (`card_governance`) | `Card` | `cards:write` | `card_not_found`, `forbidden` (the command's `canManageCard`) | `patchCard` (`commands/cards.ts`). A repository change goes through the same path the web uses for re-homing (`resolveRepo`, `card-repo.ts`) |
| Move card | POST `/cards/{card}/move` | `{ toStage, reason }` | `Card & { moveNotice? }` | `cards:write` | `card_not_found`, `invalid_stage`, `never_by_key` (into a human step, finalize or done) | `moveCardWithNotice` |
| Start card | POST `/cards/{card}/start` | `{ reason? }` | `Card & { started: 'specified' \| 'released' \| 'already_running', missing? }` | `cards:write` | `card_not_found`, `not_startable` | A draft → `specifyCard`. Held or blocked by back-off → `releaseCard` / `releaseBackoff`. Queued or claimed → 200 `already_running` |
| Cancel card | POST `/cards/{card}/cancel` | `{ reason, alsoCancelChildren?: boolean }` | `Card` | `cards:write` | `card_not_found`, `never_by_key` (`mass_cancel`: more than 3 cards at once, or a 4th within 1 hour) | `cancelCard` |
| Comment | POST `/cards/{card}/comments` | `{ body }` (1..20 000) | 201 `ThreadMessage` | `cards:comment` | `card_not_found` | `commentOnCard`. `handleMentions` is **not** called: an `@agent` mention from outside content does not start work |
| Answer Desk item | POST `/desk/{itemId}/answer` | `{ answer, optionId? }` (no `ledger`, no `remember`) | `{ item: DeskItem, ledgerEntryId, unblockedCardIds }` | `desk:answer:environment` or `desk:answer:all` | `desk_item_not_found`, `already_answered`, `wrong_kind`, `unknown_option`, `never_by_key`, `forbidden` | `keyMayCloseDeskItem`, then `answerDeskItem` with `ledger: { scope: 'decision' }` |
| Resolve Desk item | POST `/desk/{itemId}/resolve` | `{ resolution: 'approved'\|'rejected'\|'acknowledged', note? }` (no `editedBody`, no `passkey`) | `DeskItem` | same | same | gate, then `resolveDeskItem`. A key never reaches `requireStepUpToApprove` or `verifyDeskPasskeyAssertion`, because the gate refuses every item that needs them |
| Dismiss Desk item | POST `/desk/{itemId}/dismiss` | `{ note? }` | `DeskItem` | same | same | gate, then `dismissDeskItem` |
| Add backlog item | POST `/projects/{projectId}/backlog` | `{ title, description?, priority?, tags? }` | 201 `BacklogItem` | `backlog:write` | `project_not_found` | `addBacklogItem` (source `api_key`, section 10) |
| Edit backlog item | PATCH `/backlog/{itemId}` | `{ title?, description?, priority?, tags?, flagged? }` | `BacklogItem` | `backlog:write` | `backlog_item_not_found` | `editBacklogItem` |
| Drop | POST `/backlog/{itemId}/drop` | `{ reason? }` | `BacklogItem` | `backlog:write` | `backlog_item_not_found`, `not_open` | `dropBacklogItem` |
| Park / unpark | POST `/backlog/{itemId}/park`, `/unpark` | `{ reason? }` | `BacklogItem` | `backlog:write` | `backlog_item_not_found`, `not_open` / `not_parked` | **`parkBacklogItem` / `unparkBacklogItem` (new, in `commands/backlog.ts`)**. The backlog has no park state today (statuses `open`, `done`, `dropped`). API-4 adds status `parked` and the event `BacklogItemParked`/`Unparked` to the command layer, so the app and Ada get the same operation. This is the one new product operation in this design (section 12, open point 1) |
| Link | POST `/backlog/{itemId}/links` | `{ cardId }` | `BacklogItem` | `backlog:write` | `backlog_item_not_found`, `card_not_found`, `other_project` | `linkBacklogItemsIn` (`commands/backlog.ts`) |
| Unlink | DELETE `/backlog/{itemId}/links/{cardId}` | – | `BacklogItem` | `backlog:write` | same | `unlinkBacklogItemsIn` |
| Regression run | POST `/projects/{projectId}/regression-runs` | `{ platform }` (`RegressionRequestSchema`) | 201 `{ cards: CardSummary[] }` | `regression:run` | `project_not_found`, `project_archived` | `requestRegression` (`commands/regression.ts`) + `dispatcher.trigger()` |
| Test deploy | POST `/projects/{projectId}/test-deploys` | `{ env, commit? }` | 202 `{ run: DeployRun }`; `run.status` is `waiting_release` when the recipe has the owner or Ada release it | `deploy:test` | `env_not_found`, `never_by_key` (`production`), `no_recipe`, and the refusals of `requestDeployRun` | `requestDeployRun` (`delivery/runs.ts`) with `requester: { kind: 'operator' (new), id: keyId, name: keyName, provenance: 'api_key', untrusted: true }`. `releaseDecision` (`delivery/runs.ts`) releases an auto environment for any non-CEO requester, production included, so API-4 adds defence in depth: an `operator` requester on production always waits for the owner, with a unit test. The route-level refusal is then not the only guard |
| Chat with Ada / ask her to act | POST `/ada/messages` | `{ text (1..4000), intent: 'chat' \| 'act', subject?: { cardId? , projectId? } }` | 202 `{ messageId, threadId, wakeQueued }` | `ada:chat` | `ada_off`, `ada_paused` (the message is kept and the wake queued for later) | The message is posted in the key's own Ada thread (created on first use with the same helper as `newCeoChatThread`, `ceo/home.ts`, owned by the operator user). Then `enqueueWake(db, orgId, { reason: 'operator_message' (new), subjectKind: 'api_key', subjectId: keyId, untrusted: true, … })`. Ada works it as a **wake** (`ceoCallContext` origin `wake`, `untrusted: true`), and every action goes through `evaluatePolicy` and the action gate. At the end of the wake, her `done` summary is posted in the key's thread as her reply (`ada.message`) |

Built: `POST /ada/messages` and `GET /ada/messages`, see `docs/api/v1-ada.md`.

## 9. Reuse and migration: blog keys

**Decision: generalise the mechanism and keep the stores separate.** This is option b below.

| Option | For | Against |
| --- | --- | --- |
| a) Reuse `blog_api_keys` and add `org_id` and new scopes | One table, one page | Platform keys and org keys in one table: a wrong `org_id` or scope turns a blog agent's key into a key for someone's projects. Different creators (super admin and org Owner), audiences and rate classes. The blog post cap does not fit |
| **b) Shared core module; two tables and two prefixes** | One implementation of parsing, hashing, life, IP, scope and rate counting. The prefix tells the store, so a key can never be looked up in the wrong one. The blog keeps working as it is | Two key pages (they sit side by side) |
| c) Two separate implementations | No refactor | Two copies of security code drift apart |

Steps for API-2:

1. Move the generic parts of `commands/blog-keys.ts` into `apps/server/src/api-keys/core.ts`. `authenticateKey` and the blog functions keep their names and behaviour, and the blog tests stay green unchanged.
2. Add `org-keys.ts`: `createOrgApiKey`, `listOrgApiKeys`, `changeOrgApiKey`, `revokeOrgApiKey`, `orgApiKeyAudit`, `authenticateOrgKey`.
3. Web: the organization's **Settings > API keys** page (new) has a list, "New key" (name, scopes as grouped tick boxes with one plain line each, projects, card access, expiry, IP list, step-up), the show-once dialog, revoke, and the per-key audit. It is built like the platform **API keys** page that manages blog keys, and that page stays where it is, for super admins. Each page links to the other with one line: "Keys for the blog agents are on Platform > API keys."

Nothing is migrated: no blog key becomes an org key.

## 10. Trust: everything a key sends is outside content

Every piece of text a key sends is untrusted input. This holds for card text, comments, Desk answers, backlog text and chat to Ada. It is marked where it is stored, and rendered as untrusted wherever an agent or Ada reads it:

| What | Marked where (stored) | Rendered how |
| --- | --- | --- |
| Card fields and title from `POST /cards` and `PATCH /cards` | `card_untrusted` row (extend `source` CHECK to `('webhook','api_key')`, add `key_id uuid`), `fields` = the fields the key wrote, `title = true` when it wrote the title | The existing brief code (`runner-gateway/brief.ts`, lines ~319 and ~1112) already renders `card_untrusted` fields inside `renderUntrusted(...)` blocks. The label becomes `API key "<name>"` |
| Comments | `thread_messages.data.outside = { source: 'api_key', keyId }`, author = operator user | Briefs and Ada's snapshot render these messages with `renderUntrusted` instead of the ORG TEXT block. `outside: true` in the API |
| Desk answers | The `LedgerEntryAdded` payload and row carry `outside: { source: 'api_key', keyId }`; the scope is always `decision` | `aom ledger search`, briefs and Ada's evidence lookups render outside entries in an untrusted block. Ada's evidence check does **not** count an outside entry as "a ledger entry or owner rule that backs this decision" (`evidenceMissing` stays true) |
| Backlog items | `backlog_items.source = 'api_key'` (+ key id) | Ada's backlog report and BA intake render title and description with `renderCeoData` / `renderUntrusted` |
| Chat to Ada | The thread message `data.outside`; the wake has `untrusted: true` | Ada's wake prompt shows the text with `renderCeoData('API key "<name>"', text)`. `evaluatePolicy` gets `untrustedOrigin: true`, which makes the `UNTRUSTED_RECOMMEND` classes recommendations |
| Regression, deploy, moves, cancels | Enumerated inputs only; free-text `reason` stored with `outside` | Shown as data |

Rules in addition:

- `@agent` mentions in key comments start nothing.
- A key's text can never become a standing order or an owner rule ("remember").
- Ada's untrusted wake cannot release production (`releaseDecision` already refuses `production && untrusted`).

A unit test per row asserts the mark is written. A brief test asserts the untrusted block (`hasUntrustedBlock`).

## 11. Hosted service (Guildwise Cloud)

Read in `guildwise-cloud/deploy/Caddyfile` on 2026-12-20:

- Every path that no special `handle` matches, including `/api/v1/*`, goes to `reverse_proxy app:4600`. The API therefore works on the hosted service with **no change**.
- The edge log filter already deletes `Authorization`, `Idempotency-Key`, `X-Guildwise-Signature` and `X-Guildwise-Delivery` from every log line, so key secrets and signatures are not logged.
- The client IP reaches the app through the trusted proxy (`hosted-client-ip.test.ts`). Per-IP limits and IP allow lists therefore see the real address.
- SSE passes through `reverse_proxy` (it streams by default). The 25 s heartbeat keeps idle connections open.
- There is no edge rate-limit module in the Caddy build. The app's per-key and per-IP limits (section 7.1) are the real limits, so 2.0 needs no edge rate limit.

**Cloud card (optional, not part of API-2..6; suggested to the backlog):** "Cloud edge: body limit and per-IP limit for /api/v1". A `request_body max_size 1MB` handle for `/api/v1/*` (the 20 000-character text limits fit easily); a coarse per-IP limit (for example 600 per minute) if the Cloud image adds a rate-limit module; the `hosted-edge-config.test.ts` route check updated. Repository: Guildwise-Cloud. No dependency other than API-2 being live.

## 12. The mobile companion

**What exists in 2.0.** The phone is the installed web app. It signs in with a passkey (W1), uses its session, and answers routine items from notifications (D3). Passkey items offer only Review and Not now (D4), and approving one needs a passkey bound to the exact version shown (D5). A native iPhone app is parked (C6).

**What a companion needs from this API.**

- The same resource shapes: Desk items with `level` and `levelReason`, cards, board, Ada's report and Decided for you, deploy status.
- The event stream with resume, for the foreground.
- Thin events for push.
- One source for "may I act on this": `keyMayAct`/`keyRefusal`, and the existing `level`.

This design provides all of these in v1.

**How it authenticates: not with an API key.** A companion acts for a **person**, not as an operator, so it must use that person's passkey-signed device session (the PWA's today; a native app later). The rule written into the API: **passkey-level approvals stay on the device.**

- An API key request can never carry or verify a passkey assertion: the `passkey` field gives 400 `passkey_not_accepted`.
- No route issues a passkey challenge to a key.
- The gate refuses every passkey-level item for every scope (5.1 `passkey_level`).
- An approval that needs a passkey is made only through `/api/desk/:id/passkey/challenge` and `/api/desk/:id/resolve` with a WebAuthn assertion made on the person's device and bound to the item's version (`verifyDeskPasskeyAssertion`).

A later card (not API-2..6) may let `/api/v1` also accept a person's device-session bearer, with the person's own rights, so a native companion can use the same shapes. It must keep the passkey rule above. It is noted as a follow-up only.

## 13. Build cards API-2 to API-6

Repository for all five: **GuildwiseHQ**. Every card is buildable and testable on its own once its dependencies are merged. API-2 is large; API-3 to API-5 are medium; API-6 is medium.

| Card | Title | Scope | Depends on | Tests |
| --- | --- | --- | --- | --- |
| **API-2** (GWP-402) | Keys, scopes, audit and the operator identity | Migration (`users.kind`, `org_api_keys`, `org_api_log`, `api_idempotency`). Shared: `public-api/scopes.ts` (`API_SCOPES`, `effectiveScopes`), `public-api/never.ts` (`keyMayCloseDeskItem`, the three sets), `public-api/operations.ts` (the table, empty apart from `GET /me`), the error codes, the cursor codec. Server: `api-keys/core.ts` moved out of `blog-keys.ts`; `org-keys.ts`; operator user and its refusals in sign-in, passkeys, invitations, reset, 2FA, pairing, mail and push; `authenticateOrgKey` with rate limits, headers, idempotency and audit; `keysetPage`; `publicApiRoutes` with `GET /me`; key events. Web: Settings > API keys page with show-once and audit | API-1 (this design) | Unit: key life (create, show-once, hash only, expiry, revoke, IP), every scope implication, operator cannot sign in by any path, rate limit headers and 429, idempotency replay/422/409/5xx, cursor codec. The **never-list matrix** of 5.3. Blog key tests unchanged and green. Web unit test of the create dialog |
| **API-3** (GWP-403) | Read endpoints | Every row of 8.1 except `/me`: the public DTO projections and schemas, the route handlers, `{ after, limit }` added to the listed queries, project and ref resolution limited to `project_ids` (404) | API-2 | Unit per route: the right scope is required (403 without it, 200 with it), another project's ids give 404, pagination walks a list without repeats, the DTO has no internal fields (a snapshot of the keys) |
| **API-4** (GWP-404, **cancelled today; must be re-opened or re-created**, section 15) | Write endpoints | Every row of 8.2: cards (create with repository, update, move, start, cancel with `mass_cancel`), comments without mentions, Desk answer/resolve/dismiss behind the gate, backlog add/edit/drop/park/unpark/link/unlink (including the new `parked` state in `commands/backlog.ts`), regression run, test deploy (`operator` requester, production refused), Ada chat as an untrusted wake with the reply posted back, all outside-content marks of section 10 | API-2, API-3 (DTOs) | Unit per route and scope. A spy proves the gate runs before every Desk command. Production deploy refused for every scope. `never_by_key` for each `card_governance` field. Each outside-content mark is written and the brief renders it untrusted. An Ada wake from a key has `untrusted: true` and never `origin.kind = 'owner'` |
| **API-5** (GWP-405) | Events out | `toPublicEvent` mapper and the public event schemas; `GET /events` replay; `GET /events/stream` (SSE, resume, heartbeat, 2 per key); webhook subscriptions (CRUD, ping, rotate, deliveries); the store-tailing job; the sender reusing `signWebhook` and the SSRF checks through `postSignedJson`; retries, disabling, notice | API-2, API-3 (visibility and DTO helpers) | Unit: mapper coverage (every public type mapped; unmapped internal events are not sent), visibility for the operator user, replay window 410. **Webhook signature test**: the worked example of 6.4 gives exactly `sha256=2182aa68…82d3`, and the guide's `verify` accepts it and rejects a changed body or an old timestamp. Retry schedule, 410 disables, rotation sends two signatures |
| **API-6** (GWP-406) | OpenAPI description, API guide and end-to-end test | `scripts/openapi.ts` builds `docs/api/openapi.json` (OpenAPI 3.1) from `PUBLIC_API_OPERATIONS` and the zod schemas (`z.toJSONSchema`, already used in `packages/shared/src/forms/definition.ts`), including security scheme, scopes, rate headers, idempotency header and error bodies. A unit test fails when the file is stale or when a registered route is not in the table. `docs/API.md` guide with worked examples: create a key, read the board, create and start a card, answer a Desk item, verify a webhook signature (the example of 6.4), page with cursors, retry with an idempotency key, resume the stream. E2E specs (tester): a key **cannot** do any never-list action over HTTP, for every scope including `desk:answer:all` (owner-reserved item, passkey item, plan approval, recipe approval, production deploy, completion action, mass cancel); a happy path (create key in the web page → read board → create and start card → answer an environment item → receive a signed webhook and verify it) | API-3, API-4, API-5 | The OpenAPI freshness test; the E2E specs above (tester's work; builders do not edit E2E) |

The first build goes to a senior builder (risk large for API-2: authentication, a new principal, a refactor of the blog key code).

## 14. Architect's check against the card

| Acceptance criterion / test-plan point | Where | Result |
| --- | --- | --- |
| Every listed read and write operation, with method, path, request, response, scope, errors and the server command it reuses | 8.1, 8.2 (reads: projects, board, cards with fields/thread/handoffs/diffs, Desk, backlog, CI, deploy, Ada's report and Decided for you; writes: create/update/move/start/cancel with repository, comment, Desk answer, backlog drop/park/link, Ada chat and act, regression run, test deploy) | Met. `park` needs one new backlog command, named as such (open point 1) |
| Operation-to-scope map complete in both directions (test plan 2) | 4.2 | Met: each operation has one scope; each scope in 4.1 appears in 4.2 |
| Events: choice with reason, payloads for card, Desk, CI, deploy, Ada; signature with verification example; retries, ordering, replay | 6 | Met. The example was computed twice by hand (openssl and Node), so it can be checked by hand (test plan 4) |
| Keys: naming, show-once, hashed, revoke, expiry, last used, per-call audit; full scope list including the 8 named | 3, 4 | Met (all 8 named scopes plus 8 more) |
| Never-list explicit, key is a named operator never the owner (test plan 3: every never item refused for every scope incl. `desk:answer:all`) | 5 | Met. The 5.3 matrix test makes it checkable |
| Outside content and where it is marked | 10 | Met |
| Rate limits, cursor pagination, idempotency with numbers and responses (test plan 5) | 7 | Met |
| Mobile companion; passkey approvals stay on the device (test plan 6) | 12 | Met |
| Blog keys relation and Guildwise Cloud (test plan 7) | 9, 11 | Met: generalise the mechanism, keep the stores separate; no Cloud change needed, one optional Cloud card |
| Build cards API-2..6 with title, scope, repository, dependencies, test approach; OpenAPI plus guide (test plan 8) | 13 | Met |
| Filed in the vault with the document command and linked from the card | – | **Not done by this shift**: the architect has no document command. The report is committed at this path. Filing it in the vault (`projects/gwp/docs/`) is the next step for the BA or Ada (`document.file`) before the build cards start |
| Constraints: no code, reuse of commands and permission checks, /api/v1 versioned, never acts as the owner | whole document | Met: no repository file other than this report was changed |

## 15. Open points and risks

Open points (none blocks the build; defaults are chosen):

1. **Backlog "park" is new.** The backlog has statuses `open`, `done` and `dropped` and a `flagged` marker, and no park. API-4 adds a `parked` status in the backlog command so the app and Ada can use it too. If the owner would rather not have it, `POST /park` is left out and the scope map loses two operations. Default: build it.
2. **GWP-404 (API-4, write endpoints) is cancelled** on the board, while the other group cards are queued. Without it the card's write operations are not built. The BA should re-open or re-create it in group `public-api`, depending on API-2 and API-3.
3. **Involvement levels (GWP-416..419)** are not built yet. Until `involvementSwitch` exists, `involvement_owner` reads every switch as "Ask me" (Hands-on), which is the stricter answer. No API card waits for them.
4. **GWP-387** (annotated Desk items vanish): the Desk answer endpoints call the same commands and inherit that bug until it is fixed.
5. **Ada operator cards (GWP-420..422)** may change how Ada replies. This design uses only `enqueueWake`, the untrusted origin and the `done` summary, which those cards keep.

Risks:

- *A new principal.* Every path that assumes "a user is a person" (mail, sign-in, push, invitations, step-up) must refuse or skip `kind = 'operator'`. API-2 tests each one by name, and a grep test lists every `createSession` caller.
- *Project role `owner` for "All cards" keys.* `isProjectOwner` also gates project settings. The API exposes none of them, and the never-list gate and the operation table are the only way in. A unit test asserts that the table has no project-settings route.
- *Event leakage.* Events go only through `toPublicEvent` (thin data) and the operator's visibility, and a mapper test asserts that no `body`, `answer`, `secret` or `hash` key leaves.
- *Load.* Counting limits from `org_api_log` costs one indexed count per request, as the blog keys do today. If it becomes hot, counters can move to memory per process without an API change.
