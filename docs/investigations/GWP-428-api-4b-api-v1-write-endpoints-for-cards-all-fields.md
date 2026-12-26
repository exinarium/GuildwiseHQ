# API-4b: /api/v1 write endpoints for cards and comments: design

Date: 2026-12-20, revised 2026-12-22 against the landed API-3 (GWP-403) and API-4a (GWP-427) code. Status: design. Builds on the API-1 design (`docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md`, now on development; below "API-1 §n") and on the write pipeline of API-4a (`apps/server/src/routes/public-api-write.ts`). A name marked **(new)** does not exist yet.

## Revision 2026-12-22 (what the landed code changed)

| # | Assumption | Verdict | What changes |
| --- | --- | --- | --- |
| A1 | A write-registration helper runs the pipeline and gives the handler the key and the operator | Holds, other shape | The helper is `registerWrite(fastify, ctx, opId, handler, { schema?, classify? })`. The operation (method, path, scope, rate class, action, never declaration) is a **row in `PUBLIC_API_OPERATIONS`** (`packages/shared/src/public-api/operations.ts`), not route arguments. Order: `authenticateOrgKey` (key, scope, rate, audit) → static never checks → `classify` → idempotency claim → `operatorOf` → handler `({ ctx, req, key, operator })`, which returns `{ status, body, location? }`. The route's zod `schema` runs before all of this (Fastify validation). There is **no project step**. Section 3.4 is rewritten. **New fact:** `POST /api/v1/cards/:card/comments` already exists outside the pipeline (`routes/public-api.ts:121`, `commentAsKey` in `commands/org-key-actions.ts`) and is listed in `KEY_WRITES_PENDING_PIPELINE` tagged `API-4b`. This card moves it onto `registerWrite` and removes that list entry |
| A2 | A field-level never-list hook or an exported `never_by_key` error | Holds, other shape | Top-level body keys: declare `never.forbiddenFields: CARD_GOVERNANCE_FIELDS` on the operation row. `CARD_GOVERNANCE_FIELDS` already exists in `public-api/never-list.ts` (`completionAction, decisionPolicy, designGate, ownerUserId, riskTier, riskTierOverridden, manualQa`). Reuse it and do not define a second list (no `CARD_GOVERNANCE_KEYS`, no `risk` key). Keys inside `fields`: `never.targetCodes: ['card_governance']` plus a `classify` that looks at `req.body.fields`. `neverByKey(code)` is exported if a check has to throw from the handler |
| A3 | The helper takes a project resolver for `POST /cards` | Does not hold | The fallback applies. The handler's first line is `await projectSubject(ctx, key, body.projectId)` (`routes/public-api/resolve.ts`, 404 `project_not_found`). For `{card}` routes, `cardSubject(ctx, key, card)` (404 `card_not_found`) |
| A4 | Idempotency is done by API-4a | Holds | Required header (400 `idempotency_key_required`), 24 h, replay with `Idempotent-Replayed: true`, 422 `idempotency_key_reused`, 409 `idempotency_in_progress`. 4xx answers are stored too. Routes do nothing |
| A5 | API-2: `org_api_keys.name`, the operator with project memberships, a test way to mint a key | Holds | `OrgKeyAuth.name`, `operatorName(name)` = `api-key:<name>`; the display name is `<name> (API key)`. The operator's project role is `owner` for `cardAccess: 'all'` and `manager` for `'own'` (`projections/api-keys.ts:39`). Tests mint a key with `POST /api/org/api-keys` as the owner, as `test/org-api-writes.test.ts` does |
| A6 | API-3 provides the reads and the `Card`/`ThreadMessage` projections with the 3.3 names | Holds for the names; the projection is not reusable | `PublicCard` (`public-api/read.ts`) uses `description, requirements, acceptanceCriteria, affectedAreas, constraints, testPlan, type, priority, repoId`, the same names as 3.3. But the projection is written inline in the `GET /api/v1/cards/:card` handler (`read-cards.ts:131`), and it does not show `fields` (custom and research fields, `externalRef`, `reportPath`) or the flags (`docsNeeded`, `designNeeded`, `investigationOnly`, `mergeMainFirst`, `integrationTests`). So AC1's "reads back the same" cannot be shown for those. The builder extracts `toPublicCard(ctx, key, cardId)` into `routes/public-api/project-dto.ts`, reuses it for `GET` and for the write responses, and **adds** `fields` and the flags to `PublicCard` (additive, API-1 §2). The comment response is `PublicCardThreadMessage` |

Other drift (not an assumption): the `brief.ts` lines moved (card untrusted reads are now at about `:339–350` and `:1224–1237`; thread renderings at about `:484` and `:1262`). Migrations are at 3065 on development, and 3062 is used twice, so take the next free number at build time. GWP-430 (Ada key chat) already stores key text with `data.outside = { source: 'api_key', keyId }` (`ceo/key-chat.ts:163`), the same mark this design uses for comments. `docs/api/v1-ada.md` exists, so `docs/api/v1-cards-and-comments.md` sits next to it.

## 0. The question

How does an organization API key create a card (every field the web app can set, repository included), update it, and add a comment to it through `/api/v1`? The calls must go through the same server commands as the web app, never-list actions must be refused, and paths, shapes and status codes must follow API-1.

## 1. Findings

### 1.1 What API-1 fixes for this card

| API-1 | Says |
| --- | --- |
| §4.1, §4.2 | `cards:write` covers create, update (**including the repository**), move, start and cancel. `cards:comment` covers comments. Both imply `board:read`. A repository change needs only `cards:write`. |
| §8.2 | `POST /cards` → 201 `{ card: Card, specified: boolean, missing?: string[] }`. `PATCH /cards/{card}` → 200 `Card`. `POST /cards/{card}/comments` `{ body }` (1..20 000) → 201 `ThreadMessage`. `{card}` is an id or a ref, resolved inside the key's projects only. |
| §8.2 comment row, §10 | **`handleMentions` is not called.** An `@agent` mention in key text starts nothing. The comment is stored with `data.outside = { source: 'api_key', keyId }`, author = the operator user. |
| §5.1 `card_governance` | Completion action, decision policy, design gate, owner, risk tier and manual QA can never be written by a key: 403 `never_by_key`, `details.reason = 'card_governance'`. A card outside the key's projects gives 404. |
| §5.1 `finalize_merge`, `mass_cancel` | Apply to move and cancel, which this card does not build (section 7, point 1). |
| §7.3 | `Idempotency-Key` is required on every write (API-4a). |
| §7.4 | Codes a command already raises pass through unchanged. |
| §10 | Card fields and the title a key wrote go into `card_untrusted` (source `api_key` and the key id). Briefs render them in an untrusted block labelled `API key "<name>"`. |

API-1 says nothing about editing or deleting comments, so **they are not built**. A `PATCH` or `DELETE` on `/api/v1/cards/{card}/comments/{id}` hits no route (404).

### 1.2 What the code does today

- **Create:** `createCard(ctx, user, req)` (`commands/cards.ts:227`) opens the transaction and calls `createCardIn(ctx, tx, user, req, acting = {})` (`:247`), which checks project, workflow and card type, fields (`parseCardFields`), report path, **repository (`assertRepoInProject`, `:149`: 400 `invalid_repo`)**, dependencies and the architect flags, then appends `CardCreated` (and `CardSpecified`). `createCard` itself takes no `acting` argument yet.
- **Update:** `patchCard(ctx, user, idOrRef, patch)` (`:471`) → `loadManageable`, `editRefusal` (`:388`), `patchCardIn` (`:487`), where the repository goes through `assertRepoInProject` again (`:525`) and `repo_locked` applies.
- **Comment:** `commentOnCard(ctx, user, idOrRef, body)` (`:638`) is the web's. The key route uses `commentAsKey(ctx, key, idOrRef, body)` (`commands/org-key-actions.ts`), which calls `loadVisibleCard` + `assertKeyProject` + `cardMessage(..., 'comment', body)` without `data` and returns `{ cardId, messageId }`. Neither calls `handleMentions`; the web route does that afterwards (`routes/cards.ts`).
- **Repository validation** is inside the commands. `resolveRepo` (`card-repo.ts`) throws a plain `Error` (500) and is **not** used.
- **Outside content:** `card_untrusted` (`migrations/1951_card_untrusted.sql`) has `source CHECK (source IN ('webhook'))`. Written by webhook cards (`schedule-actions.ts`), read by `brief.ts` (shift brief and the card snapshot) and by API-3's `GET /cards/{card}` (`outsideContent`). Thread messages are outside in briefs only when `data.source === 'email'`. API-3's thread read marks a message `outside` when its author is an operator user or `data.untrusted === true`. The runner protocol's `untrusted.kind` is `z.enum(['email','webhook'])` (`protocol/runner.ts:442`); an older runner fails on a new enum value.
- **What the web form sets** (`apps/web/src/lib/cardForm.ts`): title, card type, workflow fields (built-in plus custom, without mock, column or hidden fields), `reportPath`, repository or "find it", completion action, docs needed, priority, design needed, investigation only, merge main first. The card page also sets dependencies, risk tier, integration tests and the design gate.

## 2. Options

### 2.1 Field shape of the write bodies

| Option | For | Against |
| --- | --- | --- |
| a) Only API-1's flat list | Exactly API-1 §8.2 | Fails requirement 1 (no affected areas, constraints, test plan, flags, dependencies, custom fields) |
| b) The internal `CreateCardRequest` as it is | Complete | Exposes never-list keys and internal names; the public shape would follow internal changes |
| **c) API-1's flat names for the six text fields, plus `fields` for every other workflow field, plus the non-governance flags** | API-1 and API-3 names kept; additions are non-breaking; the command's `parseCardFields` validates | One small mapping module |

**Choice: c.**

### 2.2 Where the outside mark is written

| Option | For | Against |
| --- | --- | --- |
| a) The route inserts `card_untrusted` after the command | No command change | Second transaction: a crash leaves key text unmarked |
| **b) Optional `outside` on `CardActing`; `createCardIn`/`patchCardIn` write the mark in the same transaction** | Atomic; web callers pass nothing | Optional last argument on `createCard`/`patchCard` |

**Choice: b.**

## 3. Design

### 3.1 Files

| File | Change |
| --- | --- |
| `packages/shared/src/public-api/cards.ts` **(new)** | Zod schemas `PublicCreateCardRequestSchema`, `PublicPatchCardRequestSchema`, `PublicCommentRequestSchema`, the text-field map and the pure helpers `toInternalCreate`, `toInternalPatch`, `governanceInFields`, `outsideFieldsOf` (3.3). Exported from `public-api/index.ts`. |
| `packages/shared/src/public-api/operations.ts` | Three rows: `cards.create`, `cards.update`, `cards.comment` (3.4). |
| `packages/shared/src/public-api/read.ts` | `PublicCard` gains `fields: Record<string, unknown>` (the workflow fields other than the six text fields and the not-public ones) and `docsNeeded`, `designNeeded`, `investigationOnly`, `mergeMainFirst`, `integrationTests` (additive). |
| `apps/server/src/routes/public-api/project-dto.ts` | `toPublicCard(ctx, key, cardId): Promise<PublicCard>` extracted from the `GET /api/v1/cards/:card` handler (same output plus the new properties); the GET handler calls it. `toPublicCardMessage(row)` likewise, if the thread mapping is needed for the comment response. |
| `apps/server/src/routes/public-api/write-cards.ts` **(new)** | `writeCardRoutes(ctx)`: the three `registerWrite` calls (3.4). Registered in `publicApiRoutes` next to `readCardRoutes`, so the audit hook covers them. |
| `apps/server/src/routes/public-api.ts` | Remove the old `app.post('/api/v1/cards/:card/comments', ...)`. |
| `apps/server/src/routes/public-api-guard.ts` | Remove `'POST /api/v1/cards/:card/comments': 'API-4b'` from `KEY_WRITES_PENDING_PIPELINE` (the list may only shrink). |
| `apps/server/src/commands/org-key-actions.ts` | `commentAsKey` stores `data: { outside: { source: 'api_key', keyId } }`, takes the `operator` from the pipeline instead of calling `operatorOf` again, and returns the message id; or the route calls `commentOnCard` directly (3.2). Remove whichever is left unused. |
| `apps/server/src/commands/cards.ts` | `CardActing` gains `outside?: OutsideMark` and `after?`. `createCard(ctx, user, req, acting?)` and `patchCard(ctx, user, idOrRef, patch, acting?)` pass it on. `createCardIn`/`patchCardIn` call `markOutside` when it is set. `commentOnCard(ctx, user, idOrRef, body, data = {})` passes `data` to `cardMessage`. |
| `apps/server/migrations/<next free>_card_untrusted_api_key.sql` **(new)** | `source` CHECK widened to `('webhook','api_key')`, `ADD COLUMN key_id uuid`. |
| `apps/server/src/runner-gateway/brief.ts` | Both card-untrusted reads and both thread renderings treat API-key text as outside, through one helper (3.6). |
| `packages/shared/src/protocol/runner.ts`, `packages/shared/src/prompt/shift-prompt.ts` | Optional `untrusted.label` (3.6). |
| `docs/api/v1-cards-and-comments.md` **(new)** | Endpoint reference (AC7), next to `docs/api/v1-ada.md`; one line under API-1 §8.2 in the API-1 design file pointing to it. |
| `apps/server/test/public-api-cards.test.ts` **(new)** | Route tests (section 5). |
| `apps/server/test/org-api-writes.test.ts` | Its comment calls now need an `Idempotency-Key` header (the 201 test reads `r.body.id`, which `PublicCardThreadMessage` still has). The scope-refusal test is unchanged: scope is checked before idempotency. |

The internal routes (`routes/cards.ts`) and their schemas are **not touched**. The E2E `e2e/tests/org-api-keys.spec.ts:77` (comment without scope → 403 naming `cards:comment`) keeps passing: the scope check runs before the header check.

### 3.2 Endpoints

All under `/api/v1`, `Authorization: Bearer gwo_…` and `Idempotency-Key` required.

| Operation id | Method, path | Scope | Success | Handler (operator = pipeline's `operator`) |
| --- | --- | --- | --- | --- |
| `cards.create` | POST `/cards` | `cards:write` | 201 `{ card: PublicCard, specified: boolean, missing?: string[], baQueued?: boolean }`, `location: /api/v1/cards/{ref}` | `projectSubject(ctx, key, body.projectId)`; `createCard(ctx, operator, toInternalCreate(body), { outside })`; `toPublicCard` |
| `cards.update` | PATCH `/cards/{card}` | `cards:write` | 200 `PublicCard` | `cardSubject(ctx, key, card)`; `patchCard(ctx, operator, cardId, toInternalPatch(body), { outside })`; `toPublicCard` |
| `cards.comment` | POST `/cards/{card}/comments` | `cards:comment` | 201 `PublicCardThreadMessage` (was `{ id, cardId }`; the old route was tagged for this card) | `cardSubject`; `commentOnCard(ctx, operator, cardId, body.body, { outside: { source: 'api_key', keyId } })`. **No `handleMentions`.** |

`backlogItemIds` on create: `createCard` gets an optional `acting.after?: (tx, created) => Promise<void>` that runs inside its transaction; the route passes `linkBacklogItemsIn(...)`. If that is awkward, leave `backlogItemIds` out (it is optional in API-1; backlog links are GWP-429's). Say in the handoff which way you went.

### 3.3 Request shapes (`packages/shared/src/public-api/cards.ts`)

```ts
import { CARD_GOVERNANCE_FIELDS } from './never-list.ts';

/** Public name -> internal code field (API-1 §8.1, the same names as API-3's PublicCard). */
export const PUBLIC_TEXT_FIELDS = {
  description: 'context', requirements: 'requirements', acceptanceCriteria: 'acceptanceCriteria',
  affectedAreas: 'affectedAreas', constraints: 'constraints', testPlan: 'testPlan',
} as const;
/** Internal field keys a key never writes in `fields`: runtime and regression internals, mock fields, links. */
export const NOT_PUBLIC_FIELDS = new Set([...MOCK_FIELD_KEYS, 'platform', 'suiteBranch', 'targetUrl', 'deployTarget',
  'mockEnv', 'mockOutbound', 'linkedLedgerIds', 'linkedDocIds', ...Object.values(PUBLIC_TEXT_FIELDS)]);

// In the schema only so the never-list sees them: the route schema runs before the never-list, and a strict schema
// without them would answer 400 instead of never_by_key (the same trick as ADA_AUTHORITY_FIELDS in ada.ts).
const governance = Object.fromEntries(Object.keys(CARD_GOVERNANCE_FIELDS).map((k) => [k, z.unknown().optional()]));
const text = z.string().max(20_000);
const writable = {
  description: text.nullable().optional(), requirements: text.nullable().optional(),
  acceptanceCriteria: z.array(z.string().max(2000)).max(100).nullable().optional(),
  affectedAreas: text.nullable().optional(), constraints: text.nullable().optional(), testPlan: text.nullable().optional(),
  fields: z.record(z.string().min(1).max(80), z.unknown()).optional(),
  priority: z.number().int().min(1).max(9).optional(),
  docsNeeded: z.boolean().optional(), designNeeded: z.boolean().optional(), investigationOnly: z.boolean().optional(),
  mergeMainFirst: z.boolean().nullable().optional(), dependencies: z.array(z.uuid()).max(50).optional(),
  ...governance,
};
export const PublicCreateCardRequestSchema = z.object({
  projectId: z.uuid(), title: z.string().min(1).max(300),
  type: CardType.default('feature'), workflowKey: z.string().min(1).optional(),
  repoId: z.uuid().optional(), findRepo: z.boolean().optional(), specify: z.boolean().optional(),
  backlogItemIds: z.array(z.uuid()).max(20).optional(),
  ...writable,
}).strict();
export const PublicPatchCardRequestSchema = z.object({
  title: z.string().min(1).max(300).optional(), repoId: z.uuid().nullable().optional(),
  integrationTests: z.boolean().optional(),
  ...writable,
}).strict();
export const PublicCommentRequestSchema = z.object({ body: z.string().min(1).max(20_000) }).strict();

/** 'card_governance' when `fields` carries a governance key (top-level keys are the operation's forbiddenFields). */
export function governanceInFields(body: unknown): 'card_governance' | null { … }
```

Rules (unchanged in substance):

- **`.strict()`**: an unknown key gets 400 `validation_error` (`stage`, `status`, `reason`, `risk` included).
- Governance keys at the top level: refused by the pipeline's `forbiddenFields` check (present with any value, even `null`). Inside `fields`: refused by the operation's `classify` (3.4). Neither reaches the command.
- `fields` keys in `NOT_PUBLIC_FIELDS` → 400 `validation_error` with `details.fields` (in the handler, before the command). Everything else goes to the command; `parseCardFields` validates (400 `invalid_fields`).
- `toInternalCreate(body)` → `CreateCardRequest` (`cardType = type`, `fields = { ...body.fields, context: body.description, … }`, undefined dropped, flags passed through). It never sets `completionAction`, `interestId` or mock fields.
- `toInternalPatch(body)`: as above. A text field sent as `null` goes as `null` inside `fields` (the command removes it, as for the web); absent stays absent. `repoId: null` clears the repository.
- `outsideFieldsOf(body)` → the internal field keys the key wrote (non-null) and `title: boolean`.

Not exposed: governance (never-list); `interestId`; mock fields, regression internals, ledger and document links. List them in the endpoint reference.

### 3.4 Registration (the landed API-4a pipeline)

Rows in `PUBLIC_API_OPERATIONS`:

```ts
'cards.create': { id: 'cards.create', method: 'POST', path: '/api/v1/cards', scope: 'cards:write', rateClass: 'write',
  action: 'cards.create', never: { forbiddenFields: CARD_GOVERNANCE_FIELDS, targetCodes: ['card_governance'], where: 'in Guildwise' } },
'cards.update': { id: 'cards.update', method: 'PATCH', path: '/api/v1/cards/{card}', scope: 'cards:write', rateClass: 'write',
  action: 'cards.update', never: { forbiddenFields: CARD_GOVERNANCE_FIELDS, targetCodes: ['card_governance'], where: 'in Guildwise' } },
'cards.comment': { id: 'cards.comment', method: 'POST', path: '/api/v1/cards/{card}/comments', scope: 'cards:comment',
  rateClass: 'write', action: 'cards.comment' },
```

Routes (`routes/public-api/write-cards.ts`):

```ts
const CardParams = z.object({ card: z.string().min(1).max(100) });
registerWrite(fastify, ctx, 'cards.create', async ({ ctx, req, key, operator }) => {
  const body = req.body as PublicCreateCardRequest;
  await projectSubject(ctx, key, body.projectId);          // 404 project_not_found (A3 fallback)
  assertPublicFields(body.fields);                          // 400 validation_error for NOT_PUBLIC_FIELDS
  const out = await createCard(ctx, operator, toInternalCreate(body), { outside: { source: 'api_key', keyId: key.keyId, ...outsideFieldsOf(body) } });
  const card = await toPublicCard(ctx, key, out.cardId);
  return { status: 201, body: { card, specified: …, ...(out.missing ? { missing: out.missing } : {}) }, location: `/api/v1/cards/${card.ref}` };
}, { schema: { body: PublicCreateCardRequestSchema }, classify: ({ req }) => governanceInFields(req.body) });
```

`cards.update` takes `{ params: CardParams, body: PublicPatchCardRequestSchema }` and the same `classify`; `cards.comment` takes `{ params: CardParams, body: PublicCommentRequestSchema }`.

Order as landed: schema → key, scope (`insufficient_scope`), rate → static never (`forbiddenFields`, `passkey`) → `classify` → idempotency → operator → handler (project/card 404, command). A never-list refusal therefore happens before the idempotency claim and is not stored; a repeat gets the same 403 because the check is deterministic. That is fine: nothing changes either way. The project 404 for create runs inside the handler, after the claim, so it is stored and replayed (also fine).

`assertWriteOperation` requires `classify` when `targetCodes` is set and the reverse, so the two always go together. `cards.create`, `cards.update` and `cards.comment` are not in `DENIED_ACTIONS`, and this card adds nothing to it.

### 3.5 Command changes (additive; web behaviour unchanged)

```ts
export interface OutsideMark { source: 'api_key'; keyId: string; fields: string[]; title: boolean }
export interface CardActing { origin?: CardOrigin; actor?: …; parentCardId?: string; outside?: OutsideMark;
  after?: (tx: Tx, created: { cardId: string; ref: string }) => Promise<void> }

async function markOutside(tx: Tx, orgId: string, cardId: string, m: OutsideMark, at: Date) {
  await tx.query(
    `INSERT INTO card_untrusted (card_id, org_id, source, key_id, fields, title, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (card_id) DO UPDATE SET
       fields = ARRAY(SELECT DISTINCT unnest(card_untrusted.fields || EXCLUDED.fields)),
       title  = card_untrusted.title OR EXCLUDED.title,
       key_id = COALESCE(card_untrusted.key_id, EXCLUDED.key_id)`,
    [cardId, orgId, m.source, m.keyId, m.fields, m.title, at]);
}
```

- `createCardIn`: after the append, `if (acting.outside) await markOutside(...)`.
- `patchCardIn`: only when there are changes, and only for the fields that changed (`outside.fields ∩ keys(changes.fields)`, `title` only when the title changed). `patchCardIn` must take an `acting`/`outside` argument for this; `patchCard` passes it on.
- A mark is never removed; a `webhook` source stays `webhook`, fields are merged. API-3's `outsideContent` then reports it with no change.
- `commentOnCard(..., data: Record<string, unknown> = {})` → `cardMessage(card, author, 'comment', body, data)`.

Events, history and permissions are the web's (`CardCreated`, `CardUpdated`, `ThreadMessagePosted`, actor `userActor(operator.id)`). A key with `cardAccess: 'own'` has project role `manager`, so `canManageCard` lets it patch only cards it created (403 `forbidden` otherwise).

### 3.6 Outside content in briefs

- **Card fields:** the two `card_untrusted` reads in `brief.ts` also select `source` and `key_id`. Label: `API key "<org_api_keys.name>"` for `api_key` (fallback `API key`), `Webhook` for `webhook`.
- **Runner compatibility:** do **not** add `'api_key'` to `untrusted.kind`. Add an optional `label: z.string().max(120).optional()` to `untrusted` (`protocol/runner.ts`). `renderShiftPrompt` uses `label ?? (kind === 'webhook' ? 'Webhook' : 'E-mail')`. For an API-key card send `{ source: 'email', label: 'API key "<name>"', fields, title }` without `kind`; an older runner shows "E-mail", still inside the untrusted block.
- **Comments:** one helper, `outsideLabelOf(data)`: `'E-mail reply'` for `data.source === 'email'`, `'API key comment'` for `data.outside?.source === 'api_key'`, else null. The thread rendering in the shift brief sets `untrusted: true` when it is non-null; the snapshot rendering uses `renderUntrusted(label, body)`. This also covers Ada key-chat messages, which carry the same `data.outside`.

### 3.7 Errors (besides API-1 §7.4)

| Situation | Status, code | From |
| --- | --- | --- |
| Governance key at the top level or inside `fields` | 403 `never_by_key`, `details.reason: 'card_governance'` | pipeline (`forbiddenFields` / `classify`) |
| Unknown body key, not-public `fields` key, bad type | 400 `validation_error` | schema / handler |
| Missing `Idempotency-Key` | 400 `idempotency_key_required` | pipeline |
| Repository not in the project | 400 `invalid_repo` | `assertRepoInProject` (API-1 names `repo_not_found`; the command's code wins per §7.4; say so in the reference) |
| Field invalid for the workflow | 400 `invalid_fields` | `parseCardFields` |
| Dependency outside the project | 400 `invalid_dependency` | command |
| Card claimed, not editable, closed; repository locked; design locked | 409 `card_claimed`, `card_not_editable`, `card_closed`, `repo_locked`, `design_locked` | command |
| Project archived | 409 `project_archived` | command |
| Not the card's manager | 403 `forbidden` | `loadManageable` |
| Card or project outside the key | 404 `card_not_found` / `project_not_found` | `cardSubject` / `projectSubject` |
| Missing scope | 403 `insufficient_scope`, `details.required` | pipeline |

Every refusal from a command happens inside its one transaction, so nothing changes.

### 3.8 Documentation (AC7)

`docs/api/v1-cards-and-comments.md`, in the style of `docs/api/v1-ada.md`: the three operations with method, path, scope, headers, request fields (public → internal names, what is not exposed), response, errors (3.7), and one curl example each with placeholder keys. One line under API-1 §8.2 in `docs/investigations/GWP-401-…md`: "Built: see docs/api/v1-cards-and-comments.md".

## 4. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Create with all fields incl. repository; reads back the same through the API; on the board | 3.2, 3.3; `GET /api/v1/cards/{card}` via the extended `toPublicCard` (fields and flags added, A6); `GET /api/v1/projects/{id}/board` |
| Update each field incl. repository; invalid value refused, nothing changed | 3.3 `toInternalPatch`, 3.5; 400 `invalid_repo`; read-back test |
| Comment shows in the thread with the caller as author | 3.2; `GET /api/v1/cards/{card}/thread` shows it with `authorName` = the operator and `outside: true` |
| Key without the scope refused | 3.4 rows: `cards:write` / `cards:comment` → 403 `insufficient_scope` |
| Same Idempotency-Key → exactly one card or comment | API-4a pipeline; test counts rows |
| Every never-list card action refused with the never-list code | 3.4 `forbiddenFields` + `classify`, each key of `CARD_GOVERNANCE_FIELDS` tested. Move into finalize/done and mass cancel have no route here |
| Documented next to the API-1 design | 3.8 |

## 5. Tests (`apps/server/test/public-api-cards.test.ts`, route level with the world helper)

Mint keys with `POST /api/org/api-keys` as the owner (as `org-api-writes.test.ts`): one with `cards:write` + `cards:comment` and the world's project, one with only `board:read`, one on another project. Every write sends an `Idempotency-Key`.

1. Create with every public field (six text fields, `fields.externalRef`, `fields.reportPath`, a custom field if the toy workflow has one, priority, flags, `mergeMainFirst`, dependencies, `repoId` of a second repository of the project). 201, `location`; `GET /api/v1/cards/{ref}` returns the same values (text fields, `fields`, flags, `repoId`, dependencies); `GET /api/v1/projects/{id}/board` lists it; `CardCreated` actor = operator.
2. Update each field in turn (table-driven), repository included. Each read-back matches; one `CardUpdated` each.
3. Invalid repository (another project's) on create (no card: count before/after) and patch (400 `invalid_repo`, card unchanged, no `CardUpdated`).
4. Comment: 201 `PublicCardThreadMessage`; the thread read shows it with the operator as author and `outside: true`; the row has `data.outside.source = 'api_key'`. A body with `@<agent name>` starts no mention task (count the rows `handleMentions` writes, before and after).
5. Scope: the `board:read` key gets 403 `insufficient_scope` on all three; nothing changes.
6. Idempotency: same key + body twice on create and on comment → same status and body, `Idempotent-Replayed: true`, one row. A different body → 422 `idempotency_key_reused`. No header → 400 `idempotency_key_required`.
7. Never-list: for each key of `CARD_GOVERNANCE_FIELDS`, on create and on patch, at the top level and inside `fields`: 403 `never_by_key`, `details.reason = 'card_governance'`; nothing changes, and no card event is written.
8. Other project: 404 on patch and comment of a card outside the key, and on create with that `projectId`.
9. Outside marks: `card_untrusted` has `source='api_key'`, `key_id`, exactly the fields and title written; a later patch merges. The shift brief has `untrusted.label = 'API key "<name>"'`, and the comment has `untrusted: true`.
10. Shared unit test for `toInternalCreate`, `toInternalPatch`, `governanceInFields`, `outsideFieldsOf`.
11. `public-api-write-pipeline.test.ts` / registration test: the three rows pass `assertWriteOperation`; `KEY_WRITES_PENDING_PIPELINE` no longer lists the comment route.
12. Regression: `cards.test.ts`, `card-edit.test.ts`, `card-priority.test.ts`, `agent-mentions.test.ts`, `hook-cards-routing.test.ts`, `blog.test.ts`, the public API read tests unchanged; `org-api-writes.test.ts` only gains the `Idempotency-Key` header on its comment calls.

The E2E over HTTP is the tester's.

## 6. Assumptions

All six were checked against the landed code on 2026-12-22; see the revision table at the top. A4 and A5 hold. A1, A2, A3 and A6 are adapted above.

## 7. Open points and risks

1. **Move, start and cancel are in no card.** API-1 puts them under `cards:write` (with `finalize_merge` and `mass_cancel`). This card leaves them out, as its requirements say; a follow-up card should add them.
2. **Comment response shape changes** from `{ id, cardId }` to `PublicCardThreadMessage` (it still has `id`). The old route was tagged as pre-pipeline for this card; no external client depends on it before 2.0.
3. **`invalid_repo` vs API-1's `repo_not_found`**: the command's code is kept (§7.4 pass-through).
4. **Older runners** show "E-mail" instead of "API key" in the untrusted label until they update.
5. Size: large (shared schemas, three routes, a projection extraction, command signatures, a migration, brief changes, about 12 test groups). Already marked large.
