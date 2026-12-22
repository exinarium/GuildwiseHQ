# API-4e: /api/v1 write endpoints to start regression runs and test deploys: design

Date: 2026-12-20, revised 2026-12-22 after GWP-403 (API-3) and GWP-427 (API-4a) landed (section 8). Status: design. This builds on the API-1 design (`docs/investigations/GWP-401-api-1-public-api-with-keys-design-part-of-2-0-the.md`, cited below as "API-1 §n") and on the write foundation of API-4a (`docs/investigations/GWP-427-api-4a-api-v1-write-foundation-idempotency-keys-an.md`). Every code name was checked in this repository on 2026-12-22. A name marked **(new)** does not exist yet.

## 0. The question

How does an organization API key start (1) a regression run for a project and (2) a test deploy to a non-production environment through `/api/v1`? Both must go through the existing server commands, so the runner gets the work exactly as it does from the app, with the same checks and approvals. Both must return the identifier the caller follows with the read endpoints. Never-list actions (production deploys) must be refused with nothing started. Paths, shapes and status codes follow API-1.

## 1. Findings

### 1.1 What API-1 fixes for this card

| API-1 | Says |
| --- | --- |
| §4.1, §4.2 | Scope `regression:run` (implies `ci:read`) → `POST /projects/{projectId}/regression-runs`. Scope `deploy:test` (implies `deploy:read`) → `POST /projects/{projectId}/test-deploys`. Both scopes exist in `packages/shared/src/public-api/scopes.ts`. |
| §8.2 regression row | Body `{ platform }` (`RegressionRequestSchema`). Response **201 `{ cards: CardSummary[] }`**. Errors `project_not_found`, `project_archived`. Reuses `requestRegression` (`commands/regression.ts`) + `dispatcher.trigger()`. |
| §8.2 test-deploy row | Body `{ env, commit? }`. Response **202 `{ run: DeployRun }`**, where `run.status` is `waiting_release` when the recipe leaves the release to the owner or Ada. Errors `env_not_found`, `never_by_key` (`production`), `no_recipe` and the refusals of `requestDeployRun`. Reuses **`requestDeployRun`** (`delivery/runs.ts`) with `requester: { kind: 'operator' (new), id, name, provenance: 'api_key', untrusted: true }`. `releaseDecision` gets no new rule: `operator` falls through like `trigger` and is never `owner`/`admin`. |
| D7 | A test deploy goes through `requestDeployRun`. The API refuses every production target **before** the call. Whether the run is released stays with the recipe and the owner. |
| §5.1 `production` | Never by a key: any deploy to a target marked `production`, `releaseFromQueue`, `requestRollback`, publishing a release. The landed never-list (`packages/shared/src/public-api/never-list.ts`) has this entry with code `production`; `DENIED_ACTIONS` already denies `deploy.release_from_queue`, `deploy.rollback`, `deploy.release` and `release.publish`. |
| §3.4 | Order: key → IP → org → scope (403 `insufficient_scope`) → project in `project_ids` (else **404**, never 403) → rate → idempotency → audit → handler. |
| §7.1 | Rate class `run`: 6 per hour per key, on top of `write`, for both operations. (Landed code has no `run` class: section 3.6.) |
| §7.3 | `Idempotency-Key` is required. A replay returns the stored status and body with `Idempotent-Replayed: true` and runs nothing. A different body gives 422 `idempotency_key_reused`. 2xx and 4xx are stored. |
| §10 | Regression and deploy inputs are enumerated values, with no free text to mark. |

### 1.2 Regression start today

- `POST /api/projects/:id/regression` (`routes/testing.ts:28`): `requireUser`, then `requestRegression(ctx, user, projectId, platform)`, then `ctx.services.dispatcher.trigger()`, then 201 `{ cards: [{ id, ref, platform }] }`.
- `requestRegression` (`commands/regression.ts:113`) uses `loadVisibleProject` (project membership), refuses a project that is not active (409 `project_archived`), then calls `regressionRunEvents`. That function refuses `no_test_stage` and `no_repo` (409) and creates one regression card per platform, queued at Test (`spawnCardEvent`, `origin: 'regression'`), plus `RegressionRequested`. The cards' owner and `requestedBy` are the calling user. The actor is `userActor(user.id)`.
- The web has **no role gate**: `RegressionDialog` shows on any board with a test stage, and the server only checks membership. The operator user is a project member of every project of its key (`projections/api-keys.ts`, `OrgApiKeyCreated`: role `owner` for `cardAccess: 'all'`, else `manager`), so it passes the same checks as a person.
- The runner side (`apps/runner/src/checks/regression-units.ts`) picks up the queued regression cards as usual. **A server command exists, so apps/runner is not touched.**
- The "identifier of the run" is the regression card ids. There is no separate run row. They are followed with `GET /api/v1/cards/{card}` (landed in API-3, `routes/public-api/read-cards.ts`).

### 1.3 Test deploy today: three different things

| Code | What it is | Started by | Fit for this card |
| --- | --- | --- | --- |
| `requestDeployRun` (`delivery/runs.ts:569`) | A deploy of a recipe **environment** (for example `local`, `staging`) at a commit. It is "the ONLY door to a deploy" (header comment): the Deploy button, `aom deploy run`, triggers and the release queue all call it. It checks the approved recipe hash, environment, targets, gate, CI, signing, the commit allow-list for automated requesters, and one open run per environment. `releaseDecision` then decides who releases | Web Deploy button (`routes/delivery.ts`, Owner/Admin), Ada, DevOps, triggers | **Yes.** API-1 D7 and §8.2 name it |
| `startTestRunIn` / `testDeployPass` (`commands/test-environments.ts:172`, `:473`) | The per-card **test environment** of the lean team's server-run "Test deploy" workflow stage. The dispatcher starts it on its own when a card is queued in a `server` stage with action `test_deploy`. It needs the card's worktree on its home workstation | Dispatcher only. **There is no web button or route that starts it** | No. A card reaches it by being moved into that stage (`POST /cards/{card}/move`, a later card). Calling it from a route would skip the workflow's own routing (`testDeployRouting`, `commands/cards.ts`) and lock ordering |
| `POST /api/runs` (`routes/runs.ts`, `startRun`) | "Run a branch" on **a person's own workstation** | A person | No. An operator has no workstation, and API-1 lists no such operation |

So the card's leads `startTestRunIn`, `testDeployPass` and `testDeployRouting` are **not** the entry point. API-1 is right to use `requestDeployRun`, and this design follows it (requirement 5 and the constraints say API-1 wins). "Card or branch" is answered in §3.5: the environment's recipe decides the branch, and a key can name a merged commit or a merged card.

### 1.4 What `requestDeployRun` already does for an automated requester

- `automated = kind !== 'owner' && kind !== 'admin'` (`runs.ts:821`). An explicit `commit` from an automated requester must be a real merge of the project (`automatedCommitAllowed`, `:414`), else `commit_not_allowed`. Without a commit, the environment's normal resolution applies. An operator gets exactly the CEO's and the triggers' commit rule.
- `releaseDecision` (`:453`): `owner`/`admin` release at once. With recipe `releasedBy: auto`, any non-CEO requester releases. With `ceo`, it waits for Ada. With `owner`, it waits for the owner. `operator` therefore never releases more than an automatic rule would.
- `actorEvent` (`:145`): events of non-owner/admin requesters get `SYSTEM_ACTOR`.
- `DeployActor.kind` is a zod enum (`packages/shared/src/events/delivery-types.ts:12`, today `owner|admin|ceo|devops|trigger|system`), and so is `DeployOrigin.provenance` (`:20`, today `owner|order|wake|session|trigger`). `DeployRequester.provenance` in `runs.ts:79` mirrors it. Nothing in `packages/shared/src/protocol` carries the requester, so **an older runner is not affected** by a new enum value.
- **CI holds re-request with the stored requester.** `reconcileCiHolds` (`delivery/ci-gate.ts`) rebuilds `requester` from `deploy_runs.requested_by`/`origin` and calls `requestDeployRun` again with no human in the loop. A production refusal that lives only in the route would not cover that path (section 3.5).
- The web Deploy route refuses anyone but an Owner or an Admin. The API cannot reuse that route. API-1 D7 deliberately calls the command with an `operator` requester instead, the same way Ada and the triggers do. Section 3.7 explains why that matches "same approvals".

### 1.5 The landed write foundation (API-4a, API-3)

- `registerWrite(fastify, ctx, opId, handler, opts?)` (`apps/server/src/routes/public-api-write.ts`). The operation must be a row of `PUBLIC_API_OPERATIONS` (`packages/shared/src/public-api/operations.ts`) with `method`, `path`, `scope`, `rateClass: 'write'` (asserted: no other class is accepted), a non-denied `action`, and optional `never: { forbiddenFields?, targetCodes?, where? }`. `opts`: `{ classify?, schema? }`. `classify` is required exactly when `targetCodes` is non-empty.
- Order in `registerWrite`: `authenticateOrgKey` (key, IP, org, scope, `read`/`write` rate, audit row) → `runStaticNeverChecks` (denied action, forbidden fields, `passkey` field → 400 `passkey_not_accepted`) → `classify({ ctx, req, key })`, async, returns a `NeverByKeyCode` or null → `neverByKey(code, where)` 403 → idempotency claim (replay sends the stored response) → `operatorOf(ctx, key)` → `handler({ ctx, req, key, operator })`, which **returns** `{ status?, body, location? }` (it does not call `reply.code`). The route's `onSend` finishes idempotency and logs.
- **There is no project check in the pipeline.** `:projectId` is not looked at by `registerWrite`. API-3's `projectSubject(ctx, key, projectId)` (`routes/public-api/resolve.ts`) does it: `assertKeyProject` + `loadVisibleProject` as the operator + org check, any 403/404 mapped to 404 `project_not_found`. `cardSubject(ctx, key, idOrRef)` does the same for cards (`card_not_found`).
- `neverByKey(code, where?)` is exported: 403 `never_by_key`, message `NEVER_BY_KEY_MESSAGE[code]` (for `production`: "Only the owner can do this, in Guildwise (production)"), `details.reason = code`.
- Idempotency (`api-keys/idempotency.ts`): required header, 24 h TTL, stored 2xx and 4xx except 401/429/409-in-progress, `Idempotent-Replayed: true`, 422 `idempotency_key_reused`, 409 `idempotency_in_progress`. A refusal thrown by `classify` comes **before** the claim, so it is not stored: a replay is refused again (safe, nothing starts).
- A per-operation limit beyond `write` is done in the command layer: `assertAdaMessageRate(ctx, key)` (`ceo/key-chat.ts`) counts the key's `org_api_log` rows for the operation in the window (the current request's row, status 0, counts; replays do not).
- API-4a §6.2: "Handlers call commands only" (no `ctx.pool`, `exec(`, `one(`, `rows(`, `store.append` in handler modules). New handler modules are flat files next to `routes/public-api.ts` (`routes/public-api-ada.ts` is the model, registered in `app.ts` after `publicApiRoutes`).
- API-3 projections: `toCardSummary(BoardCard, repoId)` (`routes/public-api/project-dto.ts`) and the `PublicCardSummary` / `PublicDeployRun` types (`packages/shared/src/public-api/read.ts`). The `PublicDeployRun` mapping is **inline** in `GET /projects/{projectId}/deploys` (`routes/public-api/read-delivery.ts`, from `listDeployRuns` + `toRunDto`); the `GET /cards/{card}` summary fields are built inline from `getCardDetail`.
- Test helper: `mintOrgKey(w, scopes, { name?, projectIds? })` (`apps/server/test/helpers/org-keys.ts`); `deliveryWorld().w` is a `World`, so it works there.

## 2. Options

### 2.1 Which command the test deploy calls

| Option | For | Against |
| --- | --- | --- |
| **a) `requestDeployRun` with an `operator` requester (API-1 D7)** | The one deploy door. Recipe, gate, CI, signing, commit allow-list and release policy all apply unchanged. API-1 fixes it | Needs `operator` in `DeployActor`, plus a production guard inside the command (section 3.5) |
| b) `startTestRunIn` / `testDeployPass` (the card's lead) | Named in the card | Dispatcher-internal, with no web start. It bypasses workflow routing and breaks API-1 |
| c) Proxy to the web Deploy route | No command change | The Owner/Admin check refuses the operator. Bypassing it would make a key an admin |

**Choice: a.**

### 2.2 Where production is refused

| Option | For | Against |
| --- | --- | --- |
| a) Pre-check only (API-1's words) | Simple. No event is written | Misses the race (a target marked production between the check and the lock) and the CI-hold re-request, which replays the operator requester |
| b) Inside `requestDeployRun` only | One place, inside the lock | An unapproved recipe would be refused as `recipe_not_approved` before the target check, so the never-list code is not guaranteed. It also writes a `DeployRunRefused` row for a never-list request |
| **c) Both: the operation's `classify` gives 403 `never_by_key` with nothing written; an `operator` rule inside the lock refuses as a backstop** | The never-list code always comes first. Covers the race and every later re-request. Defence in depth, as API-1 D3 asks | Two small checks |

**Choice: c.**

### 2.3 Response when the environment has several targets

`requestDeployRun` returns one outcome per target (`runs[]`). API-1 says `{ run }`. **Choice:** return `{ run, runs, message }`. `run` is the first outcome that was not refused, so API-1's shape still holds. `runs` and `message` are additions, which API-1 §2 allows.

## 3. Design

### 3.1 Files

| File | Change |
| --- | --- |
| `packages/shared/src/public-api/runs.ts` **(new)** | `PublicRegressionRunRequestSchema`, `PublicTestDeployRequestSchema`, the response types, `RUN_START_RATE = { limit: 6, windowMs: 3_600_000 }` and the pure `deployOutcomeError(outcomes)` (section 3.4). Exported from `public-api/index.ts` |
| `packages/shared/src/public-api/operations.ts` | Two rows (section 3.2): `regression.start` and `deploys.test`, both `rateClass: 'write'`; `deploys.test` has `never: { targetCodes: ['production'] }` |
| `packages/shared/src/events/delivery-types.ts` | `DeployActor.kind` gains `'operator'`. `DeployOrigin.provenance` gains `'api_key'` |
| `apps/server/src/delivery/runs.ts` | `DeployRequester.provenance` gains `'api_key'`. `actorEvent`: `operator` → `userActor(a.id)`. New exported `envProductionCheck(db, projectId, env)` (section 3.5). The operator production backstop inside `requestDeployRunNow` (section 3.5). `listDeployRuns` gains an optional `ids?: string[]` filter. Nothing else |
| `apps/server/src/commands/key-runs.ts` **(new)** | The command layer of the two routes, so the handler module holds no SQL (API-4a §6.2): `assertRunStartRate(ctx, key)`, `startRegressionAsKey(ctx, key, operator, projectId, platform)`, `testDeployAsKey(ctx, key, operator, projectId, body)`, `mergeCommitOfCard(...)`, `publicDeployRuns(ctx, orgId, ids)` |
| `apps/server/src/routes/public-api/project-dto.ts` | Extract `toPublicDeployRun(row)` from the inline mapping in `read-delivery.ts` and `cardSummaryOfDetail(detail)` from the inline `cards.get` fields; `read-delivery.ts` and `read-cards.ts` call them (no change in output) |
| `apps/server/src/routes/public-api-runs.ts` **(new)** | `publicApiRunRoutes(ctx)`: the two operations, registered with `registerWrite`; handlers call `commands/key-runs.ts` only |
| `apps/server/src/app.ts` | `await app.register(publicApiRunRoutes(ctx))` next to `publicApiAdaRoutes` |
| `apps/server/src/routes/public-api.ts` | `GET /api/v1/me` `limits` gains `run: { perHour: 6 }` (additive) |
| `apps/server/src/commands/regression.ts` | **No change.** It is called as it is with the operator user |
| `commands/test-environments.ts`, `commands/cards.ts`, `routes/testing.ts`, `routes/delivery.ts`, `apps/runner` | **No change** (section 1.3) |
| `docs/api/v1-regression-and-test-deploys.md` **(new)** | Endpoint reference (AC6), section 3.9 |
| `apps/server/test/public-api-runs.test.ts` **(new)** | Route and command tests (section 5) |

### 3.2 Endpoints and operation rows

All paths are under `/api/v1`. Each needs `Authorization: Bearer gwo_…` and `Idempotency-Key`. Responses carry `Guildwise-Api-Version` (set by `authenticateOrgKey`).

```ts
// packages/shared/src/public-api/operations.ts, in PUBLIC_API_OPERATIONS
'regression.start': {
  id: 'regression.start', method: 'POST', path: '/api/v1/projects/{projectId}/regression-runs',
  scope: 'regression:run', rateClass: 'write', action: 'regression.start',
},
'deploys.test': {
  id: 'deploys.test', method: 'POST', path: '/api/v1/projects/{projectId}/test-deploys',
  scope: 'deploy:test', rateClass: 'write', action: 'deploy.test',
  never: { targetCodes: ['production'] },
},
```

| Operation id | Success | Command (as the operator user) |
| --- | --- | --- |
| `regression.start` | 201 `{ cards: Array<PublicCardSummary & { platform }> }` | `requestRegression(ctx, operator, projectId, body.platform)`, then `ctx.services.dispatcher.trigger()`, exactly as `routes/testing.ts:33` |
| `deploys.test` | 202 `{ run: PublicDeployRun, runs: PublicDeployRun[], message: string }` | `requestDeployRun(ctx, { projectId, env, commit, trigger: 'request', requester })` |

`requester = { kind: 'operator', id: operator.id, name: operator.displayName, provenance: 'api_key', untrusted: true }`.

**Deviation from API-1 (`id: keyId`):** `id` is the **operator user id**. (1) API-1 §3.3 says every event's actor is `{ kind: 'user', id: operatorUserId }`, and `actorEvent` can build that only from the requester's id. (2) `reconcileCiHolds` rebuilds the requester from the stored `requested_by`, so whatever is stored must be enough on its own. (3) The key is one lookup away (`org_api_keys.operator_user_id`). `name` is the operator's display name, `<key name> (API key)` (as `OrgApiKeyCreated` writes it), so the web's "requested by" shows `<key> (API key) (operator)`.

### 3.3 Request and response shapes (`packages/shared/src/public-api/runs.ts`)

```ts
import { RegressionPlatform } from '../events/testing.ts';

export const PublicRegressionRunRequestSchema = z.object({ platform: RegressionPlatform }).strict();

export const PublicTestDeployRequestSchema = z.object({
  env: z.string().min(1).max(80),
  /** A merged commit of the project (7..64 hex). Absent: the environment's own resolution (its branch tip / gate). */
  commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
  /** Card id or ref: deploy that card's merge commit (addition to API-1, section 3.5). */
  card: z.string().min(1).max(80).optional(),
}).strict().refine((b) => !(b.commit && b.card), { message: 'give commit or card, not both', path: ['card'] });

export const RUN_START_RATE = Object.freeze({ limit: 6, windowMs: 3_600_000 });
```

- `.strict()`: unknown keys (`targets`, `trial`, `dryRun`, `rollback`, `expectCommit`, …) give 400 `validation_error`. A `passkey` key anywhere is already refused by `runStaticNeverChecks` with 400 `passkey_not_accepted`, before schema-independent checks run (the schema runs first in Fastify; either 400 is acceptable, the test asserts status 400 and that nothing was written).
- `PublicCardSummary` and `PublicDeployRun` are API-3's types. The regression response adds `platform` to each card; each `runs[]` entry adds `target`, and refused entries add `refusal`, `detail?` and `missing?`. Additions are non-breaking (API-1 §2).

### 3.4 Handlers (`routes/public-api-runs.ts`) and commands (`commands/key-runs.ts`)

```ts
// routes/public-api-runs.ts (sketch)
export function publicApiRunRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    registerWrite(fastify, ctx, 'regression.start',
      async ({ ctx, req, key, operator }) => ({
        status: 201,
        body: await startRegressionAsKey(ctx, key, operator, req.params.projectId, req.body.platform),
      }),
      { schema: { params: ProjectParams, body: PublicRegressionRunRequestSchema } });

    registerWrite(fastify, ctx, 'deploys.test',
      async ({ ctx, req, key, operator }) => ({
        status: 202,
        body: await testDeployAsKey(ctx, key, operator, req.params.projectId, req.body),
      }),
      { schema: { params: ProjectParams, body: PublicTestDeployRequestSchema },
        classify: ({ ctx, req, key }) => productionClassifier(ctx, key, req.params.projectId, req.body.env) });
  };
}
```

`ProjectParams` is `z.object({ projectId: z.string().uuid() })` (as in `read-projects.ts`). No plugin-level `onSend` hook is needed: `registerWrite` logs on the route itself.

**Regression (`startRegressionAsKey`):**

```ts
await assertRunStartRate(ctx, key);                       // section 3.6
await projectSubject(ctx, key, projectId);                // 404 project_not_found (key projects + operator visibility + org)
const r = await requestRegression(ctx, operator, projectId, platform);
ctx.services.dispatcher.trigger();
const cards = await Promise.all(r.cards.map(async (c) =>
  ({ ...cardSummaryOfDetail(await getCardDetail(ctx, operator.id, c.id)), platform: c.platform })));
return { cards };
```

The cards are owned by the operator user, as they would be by the person clicking in the web. Command errors pass through: 409 `project_archived`, `no_test_stage`, `no_repo`.

**Test deploy (`testDeployAsKey`):**

```ts
await assertRunStartRate(ctx, key);
await projectSubject(ctx, key, projectId);
const pre = await envProductionCheck(ctx.pool, projectId, body.env);
if (pre.production) throw neverByKey('production');          // the race after classify; nothing written yet
if (pre.known === false) throw notFound(`the recipe has no environment ${body.env}`, 'env_not_found');
const commit = body.card ? await mergeCommitOfCard(ctx, key, projectId, body.card) : body.commit;
const result = await requestDeployRun(ctx, { projectId, env: body.env, commit, trigger: 'request', requester });
const err = deployOutcomeError(result.runs);   // every outcome refused -> HttpError; else null
if (err) throw err;
const runs = await publicDeployRuns(ctx, key.orgId, result.runs.map((o) => o.runId)); // listDeployRuns({ ids }) → toPublicDeployRun
return { run: runs.find((r) => r.status !== 'refused')!, runs, message: result.message };
```

(`neverByKey` lives in `routes/public-api-write.ts`; `key-runs.ts` may import it, or the builder moves the factory to a neutral module and re-exports it. Its message and code must stay as they are.)

- **`mergeCommitOfCard`**: `cardSubject(ctx, key, card)` gives 404 `card_not_found` outside the key's projects; the card's project must equal `projectId`, else 404 `card_not_found`. It reads the latest `CardFinalized` event of the card: `payload->'resultRef'->>'mergeCommit'`, the same field `automatedCommitAllowed` trusts. No merge commit gives 409 `card_not_merged`. An unmerged card branch cannot be deployed by a key, for the same reason Ada cannot (`COMMIT_NOT_ALLOWED`). A "branch" deploy means the environment's own branch (no `commit`) or a merged commit from that branch.
- **`deployOutcomeError(outcomes)`** (shared, pure): null when at least one outcome is not `refused`. Otherwise it uses the first refusal: `never_by_key` → 403 `never_by_key`, `details.reason = 'production'` (the backstop); `unknown_env` → 404 `env_not_found`; any other reason (`no_recipe`, `not_recipe_mode`, `recipe_not_approved`, `recipe_changed`, `commit_not_allowed`, `gate_unsatisfied`, `run_in_progress`, `frozen`, `no_vault`, `move_in_progress`, `no_workstation`, `runner_outdated`, `unknown_target`, `runner_signature_required`, …) → **409** with `code = reason`. The message is the outcome's `detail`, and `details = { runs: [{ runId, target, refusal, detail, missing }] }`. It returns a plain `{ status, code, message, details }`; the server wraps it in `HttpError`. Refused runs keep their `DeployRunRefused` row, the same audit the web leaves.
- HttpErrors that `requestDeployRun` throws itself pass through: 422 for a commit that does not exist, and 409 `commit_moved`/`recipe_changed`.
- Status `queued` means released and on its way. `waiting_release` comes with `waitingFor: 'owner' | 'ceo'`. `waiting_ci` means held for CI. The caller follows the run with `GET /projects/{projectId}/deploys` (API-3).

### 3.5 The production never-list check (two layers)

**Layer 1, the operation's `classify` (runs in `registerWrite` before the idempotency claim and before the handler):**

```ts
// commands/key-runs.ts
export async function productionClassifier(ctx: Ctx, key: OrgKeyAuth, projectId: string, env: unknown)
  : Promise<'production' | null> {
  await projectSubject(ctx, key, projectId);   // classify runs before any project check: never leak another project's recipe
  if (typeof env !== 'string') return null;    // the schema already refused a bad body; defensive only
  return (await envProductionCheck(ctx.pool, projectId, env)).production ? 'production' : null;
}
```

```ts
// delivery/runs.ts (new, exported so it shares loadRecipeRow)
/** For a key's test deploy: does this environment exist, and would any of its targets be production? */
export async function envProductionCheck(db: Queryable, projectId: string, envName: string)
  : Promise<{ known: boolean | null; production: boolean }> {
  const row = await loadRecipeRow(db, projectId);
  const recipes = [row?.approved_parsed, row?.parsed].filter(Boolean) as Recipe[];
  if (recipes.length === 0) return { known: null, production: false };   // requestDeployRun refuses no_recipe
  const targets = recipes.flatMap((r) => r.environments.find((e) => e.name === envName)?.targets ?? []);
  const known = recipes.some((r) => r.environments.some((e) => e.name === envName));
  if (targets.length === 0) return { known, production: false };
  const hit = await one(db,
    `SELECT 1 AS x FROM deploy_targets WHERE project_id=$1 AND production AND lower(name) = ANY($2::text[]) LIMIT 1`,
    [projectId, targets.map((t) => t.toLowerCase())]);
  return { known, production: !!hit };
}
```

Conservative on purpose: it ignores `removed_at` and `role`, and it checks both the approved and the observed recipe, so a newer approval cannot switch the target under the key. It runs **before** `requestDeployRun`, so a production request writes no event, no run row and no command. The answer is 403 `never_by_key`, `details.reason: 'production'`, message "Only the owner can do this, in Guildwise (production)". The handler repeats the same check (section 3.4) for the gap between classify and the command; this is cheap and keeps "nothing written" for that gap too.

**Layer 2, inside the lock (in `requestDeployRunNow`, right after `chosen` is built and the `target_not_in_recipe` check, before the per-target loop):**

```ts
// An API key never deploys to production (API-1 §5.1), on every path that carries its requester (CI re-checks too).
if (input.requester.kind === 'operator' && chosen.some((t) => !('missing' in t) && t.production))
  return refuseAll(ctx, project, input, 'never_by_key', 'an API key never deploys to a production place', {
    recipeId: recipeRow.id, hash });
```

- It runs before any per-target side effect (`ensureCiCommitSet`, probes), so nothing starts.
- It covers the race with Layer 1, and `reconcileCiHolds` replaying an operator requester after a target was later marked production; `refuseAll` leaves no reuse, so the hold is cancelled as for any other refusal.
- `releaseFromQueue` is unaffected: there the Owner/Admin is the requester.

This card adds **no** new never-list entry and **no** route for rollback, release or publish (those actions are already in `DENIED_ACTIONS`).

### 3.6 Rate limit `run` (API-1 §7.1)

The landed pipeline has only `read` and `write` classes, and `assertWriteOperation` refuses any other. So both rows count in `write` (30/min, 500/h), and the extra **6 per hour per key** is a command-layer check, the same pattern as `assertAdaMessageRate`:

```ts
// commands/key-runs.ts
export async function assertRunStartRate(ctx: Ctx, key: OrgKeyAuth): Promise<void> {
  const n = (await one(ctx.pool,
    `SELECT count(*)::int AS n FROM org_api_log WHERE key_id=$1 AND operation IN ('regression.start','deploys.test')
        AND status < 400 AND code IS DISTINCT FROM 'idempotent_replay' AND at >= $2`,
    [key.keyId, new Date(ctx.clock.now().getTime() - RUN_START_RATE.windowMs)]))?.n as number;
  if (n > RUN_START_RATE.limit)   // the current request's row (status 0) counts
    throw new HttpError(429, 'rate_limited', `at most ${RUN_START_RATE.limit} run or deploy starts per hour per key`,
      { limit: 'run_starts_per_hour', retryAfterSeconds: Math.ceil(RUN_START_RATE.windowMs / 2000) });
}
```

It is the first line of both commands (after the idempotency claim). A 429 is not stored, so the claim is freed and the same `Idempotency-Key` can be retried later. Refused starts (403/404/409, status ≥ 400) do not count. `GET /me` reports `limits.run = { perHour: 6 }`.

### 3.7 Same approvals as the web app (requirement 3)

| Gate | Web path | API path |
| --- | --- | --- |
| Project membership, active org | `requireUser` + `loadVisibleProject` | `authenticateOrgKey` (`org_not_active`) + `projectSubject` (key's `project_ids` + the same `loadVisibleProject` as the operator) |
| Regression: active project, test stage, repository | `requestRegression` / `regressionRunEvents` | Same command, unchanged |
| Deploy: approved recipe at this hash, recipe mode, environment, targets, gate, CI, signing, freeze/window, one open run | `requestDeployRun` | Same command, unchanged |
| Who releases | Owner/Admin release at once; others per recipe | `operator` is never owner/admin: it releases only under `auto`, as a rule does; otherwise it waits for the owner or Ada (`releaseDecision`, unchanged) |
| Commit choice | A person chooses freely | Automated rule: merged commits only (`automatedCommitAllowed`, unchanged). Stricter than the web |
| Production | Owner/Admin may | Never (two layers, section 3.5) |
| Owner/Admin role check of the Deploy button | Yes | Replaced by scope `deploy:test` + `releaseDecision` (API-1 D7). A key can never release anything a rule could not. **Reviewers should know this is deliberate** |

The runner gets the work as from the web: regression cards are queued at Test for testers, and a released deploy is the same durable `deploy.exec` pinned to the approved hash. The API never enqueues a runner command itself.

### 3.8 Errors (besides API-1 §7.4)

| Situation | Status, code |
| --- | --- |
| Project outside the key, or not visible to the operator | 404 `project_not_found` |
| Missing scope | 403 `insufficient_scope`, `details.required` |
| Production environment (classify, handler re-check or backstop) | 403 `never_by_key`, `details.reason: 'production'` |
| Unknown environment | 404 `env_not_found` |
| `card` outside the key's projects or another project | 404 `card_not_found` |
| `card` not merged | 409 `card_not_merged` |
| Both `commit` and `card`, unknown key, bad platform or commit | 400 `validation_error` |
| A `passkey` field | 400 (`validation_error` from the strict schema or `passkey_not_accepted`) |
| Project archived, no test stage, no repository (regression) | 409 `project_archived`, `no_test_stage`, `no_repo` |
| Every target refused by `requestDeployRun` | 409 `<refusal reason>` with `details.runs` |
| Commit that does not exist | 422 (from the command) |
| More than 6 starts per hour per key | 429 `rate_limited`, `details.limit: 'run_starts_per_hour'` |
| More than 30 writes per minute / 500 per hour | 429 `rate_limited` (pipeline) |

### 3.9 Documentation (AC6)

Add `docs/api/v1-regression-and-test-deploys.md`, next to `docs/api/v1-ada.md` and `docs/api/events.md`. It covers both operations: path, scope, headers (`Idempotency-Key` required), body, response, statuses (`queued`, `waiting_release` + `waitingFor`, `waiting_ci`), the error table of 3.8, the limits (write class plus 6 starts per hour), the release rule ("a key never releases more than an automatic rule; production is never deployed by a key"), how to follow the run (`GET /cards/{card}`, `GET /projects/{projectId}/deploys`), and one curl example each with placeholder values only. Add one line under §8.2 of the API-1 design file: "Built: see docs/api/v1-regression-and-test-deploys.md".

## 4. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Regression through the API creates the same run as from the web and returns its identifier | 3.2/3.4: same `requestRegression` + `dispatcher.trigger()`; response `cards[].id`/`ref`. Test 1 compares with the web route |
| Test deploy through the API creates the same deploy as from the web and returns its identifier | 3.2/3.4: same `requestDeployRun`; response `run.id`. Test 7 compares with the Deploy button |
| Same Idempotency-Key starts exactly one run or deploy | API-4a pipeline. Tests 3 and 11 count cards, `deploy_runs` and `deploy.exec` |
| Project or environment without access refused | 404 `project_not_found` (`projectSubject`, also inside classify), 403 `insufficient_scope`, 404 `env_not_found`, 403 `never_by_key` for production. Tests 4, 5, 9, 12 |
| Never-list deploy refused with the never-list code, nothing starts (tested) | 3.5 two layers. Tests 9 and 10 |
| Endpoints documented next to the API-1 design | 3.9 |

## 5. Tests (`apps/server/test/public-api-runs.test.ts`; unit/route level, runner stubbed with `FakeRunner` as in `deploy-run.test.ts`)

Setup: `deliveryWorld()` (env `local` → `p5-local`, `releasedBy: auto`; env `production` → `p5-prod`, production, `releasedBy: owner`), `connectRunner({ capabilities: ['ceo:1','delivery:1'] })`, `mergeLanded(d, COMMIT)`, approve the fixture recipe, recipe mode on (as in `deploy-run.test.ts`). Keys from `mintOrgKey(d.w, scopes, { projectIds })`: one with `regression:run` + `deploy:test`, one with only `board:read`, one with **every** scope, and one on another project.

1. **Regression, same as web:** POST `platform: 'web'` → 201. One card with `card_type='regression'`, `origin='regression'`, stage `test`, status `queued`, `fields.platform='web'`, owner = operator. `RegressionRequested` has actor = operator user. Then call `POST /api/projects/:id/regression` as the owner and compare the two cards field by field (all except owner, actor and the "started by" text). The dispatcher was triggered (a spy on `ctx.services.dispatcher.trigger`).
2. `platform: 'both'` → two cards, web and mobile.
3. **Idempotency (regression):** the same key and body twice → the same body, `Idempotent-Replayed: true`, and the regression card count went up by exactly 1. The same key with `platform: 'mobile'` → 422 `idempotency_key_reused`, with no new card. Missing header → 400 `idempotency_key_required`.
4. **Scope:** the `board:read` key → 403 `insufficient_scope` on both operations. Card count, `deploy_runs` and `deploy.exec` are unchanged.
5. **Other project:** the key on another project → 404 `project_not_found` on both, with nothing created; also for `{ env: 'production' }` (classify must answer 404, not 403).
6. Archived project → 409 `project_archived`, with no card.
7. **Test deploy, same as web:** POST `{ env: 'local' }` → 202, `run.status='queued'`, `run.id` = the `deploy_runs` row; `requested_by.kind='operator'`, `requested_by.id` = operator user, `origin.provenance='api_key'`, `origin.untrusted=true`; `DeployRunRequested` actor = user operator; one `deploy.exec` to the FakeRunner with the approved hash. Compare with the owner's Deploy button for `local` (after the first run ends): same env, target, hash and commit.
8. **Release stays with the recipe:** approve a recipe variant where `local` is `releasedBy: owner` (non-production) → 202, `run.status='waiting_release'`, `waitingFor='owner'`, no `deploy.exec`, and the run is in the owner's `/api/delivery/queue`.
9. **Never-list, layer 1:** POST `{ env: 'production' }` with the deploy key and with the all-scopes key → 403 `never_by_key`, `details.reason='production'`. **No** `deploy_runs` row, no `DeployRunRequested`/`DeployRunRefused`/`DeployRunQueued` event, no `deploy.exec`, no `api_idempotency` row left (counts before and after). Also with `commit: COMMIT` and with `card`. Also when the recipe is changed-unapproved and the observed version adds a production target to `local`. A replay with the same key is refused again the same way.
10. **Never-list, layer 2 (command test):** `requestDeployRun(ctx, { env: 'production', requester: operatorReq })` directly → one `refused` outcome with `refusal='never_by_key'`, no `deploy.exec`, no `ensureCiCommitSet` work. Mark `p5-local` `production=true` in the DB, then request `local` as the operator → refused in the same way. Also a CI-hold re-check with an operator requester on a target later marked production → refused, and the hold cancelled.
11. **Idempotency (deploy):** the same key and body twice → one `DeployRunRequested`, one `deploy.exec`, and a byte-identical replay body.
12. Unknown env → 404 `env_not_found`, with nothing written.
13. **Commit rule:** an unmerged hex commit → 409 `commit_not_allowed` with `details.runs[0].runId`. `card` of a merged card (`CardFinalized` with `resultRef.mergeCommit`) → the run's commit is that merge commit. An unmerged card → 409 `card_not_merged`. A card of another project → 404 `card_not_found`. `commit` and `card` together → 400.
14. **Strict body:** `targets`, `rollback`, `trial`, `dryRun` or `passkey` → 400, with nothing written.
15. **Run rate:** seven successful starts in the hour (mixed regression and deploy, test clock) → the 7th is 429 `rate_limited`, `details.limit='run_starts_per_hour'`, nothing started; refused starts and replays do not count.
16. **Unit (shared):** `deployOutcomeError` maps every outcome mix (one ok + one refused → null; all refused → the first reason's code; `unknown_env` → 404; `never_by_key` → 403). `releaseDecision` with an `operator` requester for `auto`/`ceo`/`owner` × production → release only for `auto`. The two new rows pass `assertWriteOperation` (the existing never-list test "every write row declares an action" covers them).
17. **Existing suites, unchanged and green:** `deploy-run.test.ts`, `ci-hold.test.ts`, `regression-loop.test.ts`, `regression-schedule.test.ts`, `pr-only-regression.test.ts`, `test-environment.test.ts`, `test-deploy-skip-unit.test.ts`, `blog.test.ts`, `public-api-read.test.ts` (the extracted projections), `public-api-write-pipeline.test.ts`, `public-api-never-list.test.ts`. Unit suites only. The HTTP E2E belongs to the tester.

## 6. Assumptions about the dependencies (checked 2026-12-22, section 8)

| # | Assumption | Result |
| --- | --- | --- |
| A1 | API-4a registration helper runs auth, scope, project, rate and idempotency before the handler and passes `{ key, operator }` | **Revised.** `registerWrite(fastify, ctx, opId, handler, opts)` exists, but there is no project check in it and handlers return `{ status, body }`. The handlers call `projectSubject` themselves (and so does `classify`); module is the flat file `routes/public-api-runs.ts` with a command module `commands/key-runs.ts` |
| A2 | A request-dependent never-list refusal is possible | **Holds.** `classify` (async, `targetCodes`) and `neverByKey(code)` both exist; layer 1 uses `classify` |
| A3 | `production` entry exists; actions allowed | **Holds.** Code `production`; `regression.start`/`deploy.test` are not denied; release/rollback/publish are |
| A4 | Idempotency fully in the pipeline | **Holds.** Note: a `classify` refusal is not stored, so a replay is refused again (safe) |
| A5 | Operator is a project member, display name `<key> (API key)`, rate class `run` 6/h, a test key helper | **Revised for the rate class only.** Membership, display name and `mintOrgKey` hold; there is no `run` class, so the 6/h limit is `assertRunStartRate` (section 3.6) |
| A6 | `toPublicCardSummary` / `toPublicDeployRun` and the follow-up reads exist | **Revised.** The reads exist; the projections are `toCardSummary(BoardCard)` and an inline deploy-run mapping. Extract `toPublicDeployRun(row)` and `cardSummaryOfDetail(detail)` into `project-dto.ts` and reuse them |

## 7. Open points and risks

1. **The card's leads were not the entry points.** `startTestRunIn`, `testDeployPass` and `testDeployRouting` are the dispatcher's per-card test environment, with no web start (section 1.3).
2. **"Card or branch".** A card means its merge commit (`card` field, an addition to API-1). A branch means the environment's configured branch. Unmerged card branches are not deployable by a key, the same rule as for Ada.
3. **Deviation `requester.id`:** operator user id instead of key id (section 3.2).
4. **Deploy route role check.** The API path does not reuse the Owner/Admin check of the Deploy button, as API-1 D7 decides. It cannot release more than a rule, and production is refused twice (three checks counting the handler re-check).
5. **Cards owned by an operator** (the regression cards here): Desk nudges and push go to `card_owner` first, and mail and push skip operators. A person may then not hear about a question on such a card. Cross-cutting for API-2/API-4, not changed here; a backlog follow-up.
6. **Conflicts with GWP-428** (same group, in build): both add rows to `operations.ts` and may touch `project-dto.ts`. Additive; resolve by keeping both.
7. **Size:** large (one shared enum change, one command backstop, a command module, two routes, two extracted projections, docs, about 17 test groups).

## 8. Assumption review, 2026-12-22

Checked against the working branch at `09079cb61` (API-3 and API-4a merged): `routes/public-api-write.ts`, `routes/public-api-guard.ts`, `api-keys/idempotency.ts`, `commands/org-keys.ts` (`authenticateOrgKey`, `RATE`), `commands/org-key-actions.ts` (`operatorOf`), `projections/api-keys.ts`, `routes/public-api/resolve.ts`, `project-dto.ts`, `read-delivery.ts`, `read-cards.ts`, `routes/public-api-ada.ts` + `ceo/key-chat.ts` (per-operation rate pattern), `packages/shared/src/public-api/{operations,never-list,never,scopes,read}.ts`, `test/helpers/org-keys.ts`, `test/helpers/delivery.ts`, and the unchanged command names in `delivery/runs.ts`, `commands/regression.ts` and `routes/testing.ts`.

What changed in this design:

- **A1:** the real helper signature; `projectSubject` called by the commands and by `classify` (the pipeline has no project step, and `classify` runs before the handler, so without it a key could learn whether another project's environment is production); handler bodies moved into `commands/key-runs.ts` to keep the route module free of SQL (API-4a §6.2); flat route file registered in `app.ts`.
- **A5:** rate class `run` replaced by `rateClass: 'write'` plus `assertRunStartRate` (6/h per key across both operations), with `GET /me` reporting it.
- **A6:** projections extracted from API-3's inline code rather than assumed.
- Layer 1 of the production check now uses the operation's declared `targetCodes: ['production']` and `classify`, the mechanism API-4a built for this; the handler keeps a cheap re-check. Behaviour and tests are otherwise unchanged.
