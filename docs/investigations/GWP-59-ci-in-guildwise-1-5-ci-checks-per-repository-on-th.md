# CI checks per repository: definition, vault storage, approval by hash, Environments page block

Part 1 of 5 of "CI in Guildwise". This part defines CI checks, stores them, gets them approved and lets people edit them.
It runs nothing. Running (3/5), the gate (4/5), import (2/5) and manual mode (5/5) build on the shared schema and the
server read model described here.

## The question

How do we store a CI definition per repository in the project vault `delivery/`, approve each file by hash the way
recipes are approved, and edit it on the Environments page, without changing how existing recipes, gates and environments
behave?

## Findings

### Where things live (answers to the planning questions)

- **The vault is written by the runner, not the server.** The server never touches a vault. It sends a durable runner
  command (`recipe.inspect`, `recipe.write`) to a workstation that holds the project vault (`workstationForVault`,
  `apps/server/src/delivery/recipes.ts:83`). The workstation runs `DeliveryService` (`apps/runner/src/delivery/service.ts`)
  and reports back in `command.result`. The gateway hands the result to `applyInspectResult` / `applyWriteResult`
  (`apps/server/src/runner-gateway/handlers.ts:898-912`). So "DeliveryService.write" in the card is the runner side. The
  HTTP routes are in `apps/server/src/routes/delivery.ts`.
- **Owner-only approval is enforced on the server.** `approveRecipe` calls `ownerOrThrow`, which checks the org role
  (`orgRoleOf(...) !== 'owner'` → 403), `recipes.ts:348-351`. The web gets `canApprove: role === 'owner'` from
  `deliverySettings` (`apps/server/src/delivery/queries.ts:97`). Editing the guided setup is limited to the project
  owner (`projectOwnerOrThrow`, `setup.ts:74`; `canEdit: p.my_role === 'owner'`).
- **Approval by hash.** The workstation reports what it sees (hash, files, parsed recipe). The server records it as
  `DeliveryRecipeObserved`. Only the Owner's button records `DeliveryRecipeApproved { hash, vaultCommit }`, and only if
  `observed_hash === hash` (otherwise 409 `recipe_changed`). A later different observation is `DeliveryRecipeDrifted`, and the
  status becomes `changed_unapproved`. The runner checks the hash again before it runs (`exec.ts:205-207` reads the bundle and
  compares).
- **Secret scan.** `findSecret` (`packages/shared/src/delivery/recipe.ts:223`) is the shared scan. `DeliveryService.write`
  refuses a file it flags, and `inspectBundle` reports it as lint `secret_in_file`.
- **Test Postgres (A22).** `apps/runner/src/box/test-services.ts` takes a JSON `TestRecipe` (digest-pinned images, ports)
  and plans an internal network plus a port bridge. It gives Postgres a 1 GB `/dev/shm` (`isPostgresImage`). A CI job should
  only *declare* "a test Postgres". Card 3/5 turns that declaration into a `TestService` and calls `planTestServices` /
  `runTestServices`. This card does not touch `test-services.ts`.
- **Repositories.** `project_repos` (`name` like `owner/repo`, or deeper for GitLab/Azure: `group/sub/project`; `removed_at`).
  A hosting repository and the core repository it carries as a submodule are both project repos (`submodule-pin.ts`).

### The trap: `delivery/` is hashed as one bundle

The recipe hash is `bundleHash` over **every file** under `<folder>/delivery/` (`readBundleAtCommit` /
`readBundleFromDir`, `apps/runner/src/delivery/bundle.ts`). And `saveDeliveryDir` (`apps/runner/src/vaults/delivery.ts:54`)
**deletes the whole `delivery/` folder** before it writes a recipe. If `delivery/ci/<repo>.yml` were simply added:

1. Every CI edit would change the recipe hash. The approved recipe would drift to `changed_unapproved`, deploys would stop,
   and a guided setup would need a new dry run. That breaks "existing recipes behave the same".
2. Every guided-setup save (`recipe.write`) and every `aom recipe save` would delete the CI files.
3. A project with CI files and no `recipe.yaml` would get an `observed` recipe with the lint error `no_recipe`.
4. An **older runner** that does not know about `ci/` would do all of the above, even after new runners are fixed.

So `delivery/ci/` must be a **reserved sub-folder**. It is outside the recipe bundle, kept on recipe writes, and has its own
per-file approval.

## Options compared

| Option | Card fit | Recipe unaffected | Old runners | Effort |
| --- | --- | --- | --- | --- |
| A. `delivery/ci/<repo>.yml`, `ci/` excluded from the recipe bundle and kept on recipe writes; per-file hash and approval | Yes (one file per repository under `delivery/`) | Yes | Needs server-side guards (below) | Medium |
| B. Include `ci/` in the recipe bundle (one approval for everything) | No: the card wants per-file approval; a CI edit would block deploys | No | Same | Low |
| C. Store outside `delivery/` (`<folder>/ci/`) | No (AC2: "under the project vault `delivery/`") | Yes | No change | Low |
| D. Store the definition in the server DB only | No (card: in the vault, by hash) | Yes | Yes | Low |

**Recommendation: A.**

## Design

### 1. Shared data model: `packages/shared/src/delivery/ci.ts` (new, exported from `delivery/index.ts`)

Keep it in its own file. Do not grow `recipe.ts`: card 4/5 edits `recipe.ts`/`gate.ts`, and a separate file avoids
conflicts.

File format (`delivery/ci/<slug>.yml`, YAML, written by the server's serializer):

```yaml
# CI checks for acme/web. Edit them on the Environments page; any change needs the Owner's approval.
version: 1
repo: acme/web
jobs:
  - name: test
    workdir: apps/server        # optional, relative to the repository root
    timeoutMin: 30              # optional
    services:
      - kind: postgres          # the only kind for now
        version: '16'           # optional, default 16
        database: test          # optional
        urlEnv: DATABASE_URL    # optional: the variable the job reads the connection URL from
    secrets: [NPM_TOKEN]        # names only: requests, never values, nothing granted by default
    steps:
      - name: Install
        run: pnpm install --frozen-lockfile
      - name: Test
        run: pnpm test
```

Schema (zod 4; use `z.strictObject` so a typo like `step:` is an error, not ignored):

```ts
export const CI_DIR = 'ci';                 // delivery/ci/
export const CI_VERSION = 1;
export const CI_SERVICE_KINDS = ['postgres'] as const;
export const CI_POSTGRES_VERSIONS = ['14', '15', '16', '17', '18'] as const;

const CiStep = z.strictObject({
  name: z.string().trim().min(1, 'a step needs a name').max(80),
  run: z.string().max(4000).refine((s) => s.trim().length > 0, 'the command is empty'),
});
const CiPostgres = z.strictObject({
  kind: z.literal('postgres'),
  version: z.enum(CI_POSTGRES_VERSIONS).default('16'),
  database: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).default('test'),
  urlEnv: z.string().regex(SECRET_NAME).default('DATABASE_URL'),
});
// a discriminated union with one member today; an unknown kind gets a custom message:
//   'unknown service "redis": only a test Postgres (kind: postgres) is supported'
const CiService = z.discriminatedUnion('kind', [CiPostgres]);
const CiJob = z.strictObject({
  name: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/),
  workdir: RepoRelPath.optional(),          // same rules as SafeRelPath in recipe.ts: no leading /, no .., no C:
  timeoutMin: z.number().int().min(1).max(360).optional(),
  services: z.array(CiService).max(3).default([]),
  secrets: z.array(z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE')).max(20).default([]),
  steps: z.array(CiStep).min(1, 'a job needs at least one step').max(50),
});
export const CiDefinitionSchema = z.strictObject({
  version: z.literal(CI_VERSION),
  repo: z.string().min(1).max(400),
  jobs: z.array(CiJob).min(1).max(20),
});
export type CiDefinition = z.output<typeof CiDefinitionSchema>;
```

Functions (all pure, never throw):

- `parseCiDefinition(text): { ok: true; definition } | { ok: false; error }`. It parses the YAML, then the schema, then the
  cross-field checks:
  - a duplicate job name, case-insensitive: `job "test" is listed twice`;
  - a duplicate secret in a job;
  - more than one Postgres in a job: `job "test" has two test Postgres services: one is enough`.
  Errors are turned into plain words with job and step names, never raw zod paths:
  `job "test", step 2 ("Run tests"): the command is empty`. Keep the joined message at 800 characters or less, like
  `parseRecipe`.
- `validateCiDefinition(input: unknown)`: the same checks on an object (the API body), with the same messages.
- `serializeCiDefinition(def): string`. It is **deterministic**: a fixed key order, defaults written out, `yaml`
  `stringify` with `lineWidth: 0`, and the one header comment line. The same definition always gives the same bytes, and so
  the same hash. The web never sends YAML. It sends the structured definition, and the server serializes it.
- `ciFileHash(content: string): string` = `sha256Hex(content)`. This is the same per-file sha256 as a `BundleEntry`. The
  "file's hash" in AC3 is this value.
- `ciFilePath(repoName): string` = `` `ci/${slug}.yml` ``, where slug = lower-case, `/` → `__`, any other character outside
  `[a-z0-9._-]` → `-`. Example: `acme/web` → `ci/acme__web.yml`.
  `isCiPath(path)` = `path === 'ci' || path.startsWith('ci/')` (relative to `delivery/`).
- `withoutCiFiles(inspect: RecipeInspectResult): RecipeInspectResult`. This is the server's guard against old runners (§4).
  It drops `ci/` files and `ci/` lint items and recomputes `hash = bundleHash(rest)`. If nothing is left it returns
  `present: false`, `recipe: null`, `lint: []`, with no `parseError`.
- `ciDiff(approved, observed): string[]`. Plain-words changes for the approval view, the same style as `recipeDiff`:
  "New job lint", "Job test: step 2 command changed", "Job test: asks for secret NPM_TOKEN".
- `lintCiDefinition({ path, definition, parseError, secret, repoName })` returns `LintItem`-like items with codes
  `ci_parse_error | ci_secret_in_file | ci_repo_mismatch` (errors) and `ci_secret_requested` (warn).
  `ci_repo_mismatch`: the file's `repo:` is not the repository its file name belongs to.

### 2. Wire protocol (`packages/shared/src/delivery/protocol.ts`, `packages/shared/src/protocol/runner.ts`)

```ts
export const CI_CHECKS_CAPABILITY = 'ci-checks:1';   // announced in hello by a runner that knows delivery/ci/

export const CiInspectPayloadSchema = z.object({ projectId: z.uuid(), vault: DeployVaultRefSchema,
  commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional() });
export const CiFileInfoSchema = z.object({
  path: z.string().max(300),               // 'ci/acme__web.yml'
  sha256: z.string().length(64),
  definition: z.unknown().nullable(),      // parsed + normalized, null when unreadable
  parseError: z.string().max(1000).optional(),
  secret: z.string().max(80).nullable().optional(),
});
export const CiInspectResultSchema = z.union([
  z.object({ ok: z.literal(true), vaultCommit: z.string().nullable(), files: z.array(CiFileInfoSchema).max(50) }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
export const CiWritePayloadSchema = z.object({
  projectId: z.uuid(), vault: DeployVaultRefSchema,
  path: z.string().min(1).max(200),        // must be ciFilePath(repo); the runner checks it
  repo: z.string().min(1).max(400),
  content: z.string().max(64_000).nullable(),   // null = remove the file
  expectedSha256: z.string().length(64).nullable(),
  commitMessage: z.string().min(1).max(200),
});
export const CiWriteResultSchema = z.union([
  z.object({ ok: z.literal(true), committed: z.boolean(), pushed: z.boolean(), vaultCommit: z.string().nullable(),
             inspected: CiInspectResultSchema }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
```

Add `'ci.inspect'` and `'ci.write'` to the runner command list and to `CommandPayloadSchemas` (`protocol/runner.ts:1538`
and `:1700`).

### 3. Runner (`apps/runner`)

- `delivery/bundle.ts`: in `readBundleAtCommit` and `readBundleFromDir`, **skip the top-level `ci` directory**. No `ci/`
  file enters a recipe `Bundle`, its hash, its lint, or the deploy export. `exec.ts` uses these readers, so deploys
  exclude it too. Add `readCiAtCommit(dir, folder, commit)` / `readCiFromDir(root)`. They read only `delivery/ci/*.yml`
  (flat, plain files, no symlinks, at most 50 files and 1 MB, same `BundleError` codes) and return
  `CiInspectResult.files` (sha256, `findSecret`, `parseCiDefinition`).
- `vaults/delivery.ts`:
  - `saveDeliveryDir` **keeps `ci/`**. Remove every entry of the target folder except `ci`, instead of
    `rmSync(target)`. `git add -A -- rel` stays as it is.
  - New `saveCiFile(dir, folder, path, content | null, identity, { commit, message })`. It runs the same
    `isSafeVaultPath` and `refuseSymlinks` checks as `saveDeliveryDir`, then writes or removes exactly
    `<folder>/delivery/<path>` (mode 644). It stages and commits **only that path**. Identical content is a success with no
    commit, as before.
- `vaults/manager.ts`: `saveCiFile(cmd)`, serialized per vault like `saveDelivery` (local: no commit; git: ensureClone,
  commit, syncVault, report `pushed`/`paused`). Add it to the `DeliveryVaults` interface.
- `delivery/service.ts`:
  - `ciInspect(p)` follows the pattern of `inspect` (local folder or at a commit). It never throws.
  - `ciWrite(p)` refuses, with a plain reason, in these cases:
    - the path is not exactly `ci/<slug>.yml` (`/^ci\/[a-z0-9._-]+\.yml$/`, plus `isSafeVaultPath`);
    - the content `findSecret` flags (`"<path> contains <what>: CI checks name their secrets and never hold them"`);
    - content `parseCiDefinition` rejects (so this command can never write a recipe or a script);
    - a `repo:` that is not `p.repo`, or a path that is not `ciFilePath(p.repo)`;
    - `sha256 !== expectedSha256`.
    Then it calls `saveCiFile`, then `ciInspect` at the new commit. It never throws.
  - `write()` (guided `recipe.write`) refuses any `files[].path` or `keep` entry under `ci/`. `readScratch()`
    (`aom recipe save`) refuses a scratch folder that contains `ci/` ("CI checks are edited on the Environments page").
- `runner.ts`: dispatch `ci.inspect` / `ci.write` next to `recipe.inspect` (`:4973`), and add `CI_CHECKS_CAPABILITY` to
  the hello capabilities (`:2511`).
- **Policy gate**: `ci.write` is **not** added to `ALWAYS_HELD`. The authority is the Owner's hash approval on the server.
  The steps only ever run in the sandbox (card 3/5), and the runner accepts only a valid CI definition at one fixed path.
  Agent writes into `delivery/` through `vault.write` stay held by `gateVaultWrite` (unchanged). This is a choice: card
  3/5 must make **releasing secret values into a CI job** need a local or passkey approval, and not trust the server's
  grant alone (see Risks).

### 4. Server (`apps/server`)

**Migration** `apps/server/migrations/30xx_ci_definitions.sql` (take the next free number at build time; 3029 is the
latest today):

```sql
CREATE TABLE ci_definitions (
  id               uuid PRIMARY KEY,
  org_id           uuid NOT NULL,
  project_id       uuid NOT NULL,
  path             text NOT NULL,              -- 'ci/acme__web.yml' (relative to delivery/)
  repo_name        text NOT NULL,              -- from the file (or the repo it was written for)
  present          boolean NOT NULL DEFAULT false,
  observed_sha256  text, observed_commit text, observed_at timestamptz,
  parsed           jsonb, parse_error text, lint jsonb NOT NULL DEFAULT '[]',
  approved_sha256  text, approved_commit text, approved_parsed jsonb, approved_at timestamptz, approved_by uuid,
  status           text NOT NULL CHECK (status IN ('none','awaiting_approval','approved','changed','removed')),
  last_write_error text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);
CREATE TABLE ci_secret_grants (
  project_id uuid NOT NULL,
  path text NOT NULL, job text NOT NULL, secret text NOT NULL,
  granted_by uuid NOT NULL, granted_at timestamptz NOT NULL,
  PRIMARY KEY (project_id, path, job, secret)
);
```

(No foreign keys, matching `delivery_recipes` in `2224_delivery.sql`: projections are rebuilt by replay.)

**Events** (`packages/shared/src/events/delivery.ts`, audience project, all replay-safe, no secret values):

- `CiDefinitionObserved { definitionId, orgId, projectId, path, repo, present, sha256|null, vaultCommit|null, definition|null, parseError?, lint, workstationId? }`
- `CiDefinitionApproved { definitionId, orgId, projectId, path, sha256|null, vaultCommit|null, by }`. `sha256: null`
  approves a **removal** (status `removed` → `none`, approval cleared).
- `CiDefinitionSaveRequested { projectId, orgId, path, repo, sha256|null, commandId, by }` and
  `CiDefinitionSaveResult { projectId, orgId, path, commandId, ok, error|null, vaultCommit|null }` (the audit trail, and
  `last_write_error`).
- `CiSecretGranted` / `CiSecretGrantRevoked { projectId, orgId, path, job, secret, by }`.

**Projection** (`apps/server/src/projections/delivery.ts`). The status is a function of (present, observed, approved):

| present | approved_sha256 | observed = approved | status |
| --- | --- | --- | --- |
| no | null | – | `none` |
| yes | null | – | `awaiting_approval` |
| yes | set | yes | `approved` |
| yes | set | no | `changed` |
| no | set | – | `removed` (still "not approved", never "no CI") |

**Logic** in `apps/server/src/delivery/ci-checks.ts` (new):

- `requestCiInspect(ctx, projectId)`: like `requestRecipeInspect`. It reuses `projectVault` / `workstationForVault`,
  sends to a workstation with `CI_CHECKS_CAPABILITY` only, and does not repeat a pending request.
- `observeCi(ctx, projectId, result, wsId)`: for every file returned, plus every existing row whose path is no longer
  returned (now absent), append `CiDefinitionObserved` when its (present, sha256) changed. Files returned for a path that
  matches no attached repository are kept, and the UI shows them as "not attached".
- `saveCiDefinition(ctx, user, projectId, repoId, { definition, baseSha256 })`:
  1. Permission: `canEdit` = project owner, or org Owner/Admin. The project must be active.
  2. `validateCiDefinition`, with `repo` forced to the repository's name. An error gives 422 `ci_invalid` with the plain
     message.
  3. `text = serializeCiDefinition(def)`. If `findSecret(text)` flags it: 422 `ci_secret`, "the definition contains
     <what>: name the secret on the job instead". This is the same scan as recipe scripts, run again on the runner.
  4. `baseSha256` must equal the row's `observed_sha256` (or both null). Otherwise 409 `ci_changed`, "the CI checks
     changed since you opened them: reload".
  5. No workstation, or one without the capability, or offline: 409 with the same wording style as
     `setupBlockedReason` ("Guildwise on <computer> needs an update for CI checks").
  6. In one transaction, supersede a pending `ci.write` for the same project and path (as `publishSetup` does for
     `recipe.write`), enqueue `ci.write` with a 1 h TTL, and append `CiDefinitionSaveRequested`. Return
     `{ commandId, sha256 }`.
- `removeCiDefinition(...)`: **org Owner only** (removing CI lowers what is checked). It sends `ci.write` with
  `content: null`.
- `approveCiDefinition(ctx, user, projectId, repoId, sha256 | null)`: **org Owner only**, using the same check as
  `ownerOrThrow` (403 for every other role).
  - Row `FOR UPDATE`. `observed_sha256 !== sha256` (or the status is not `removed` for a null approval) → 409 `ci_changed`.
  - Lint errors (a parse error, a secret, a repo mismatch) → 422.
  - Otherwise append `CiDefinitionApproved`. It does **not** touch `delivery_recipes`, the delivery mode or runs.
- `setCiSecretGrant(...)`: org Owner only. The job must declare the secret in the observed definition, else 422.
- `ciChecksDto(ctx, user, projectId)`: builds the DTO below.
- `approvedCiDefinitions(db, projectId)`: returns `[{ repoId, repoName, path, sha256, vaultCommit, definition }]` for the
  later cards. It returns only rows with status `approved`.

**Gateway** (`runner-gateway/handlers.ts`): `ci.inspect` → `completeCommand` + `observeCi`. `ci.write` →
`completeCommand` + `observeCi(result.inspected)` + `CiDefinitionSaveResult`.

**Triggers**: `onProjectVaultSynced` (`recipes.ts:641`) also calls `requestCiInspect` when the project has a
`ci_definitions` row **or** a `delivery_recipes` row. That way a file added by hand in the vault repository is noticed. The
GET endpoint asks for one inspect when the project has never been inspected for CI.

**Old-runner guards** (recipes must keep working while workstations update):

1. `applyInspectResult` and `applyWriteResult` pass the result through `withoutCiFiles` before `observeRecipe`. An old
   runner's hash that includes `ci/` is recomputed without it, so no false drift and no `no_recipe` lint.
2. When the project has any present CI file:
   - `publishSetup` (guided `recipe.write`) and the `recipe.save` begin phase refuse a workstation without
     `CI_CHECKS_CAPABILITY`. An old runner would delete `delivery/ci/`.
   - Dispatching `deploy.exec` (`runs.ts`) refuses or waits, with "Guildwise on <computer> needs an update", for a deploying
     workstation without the capability. An old runner would compute a hash that includes `ci/` and refuse with a hash
     mismatch anyway. This turns that into a clear message.

**Routes** (`apps/server/src/routes/delivery.ts`; request schemas from shared):

| Method | Path | Who | Body / answer |
| --- | --- | --- | --- |
| GET | `/api/projects/:id/ci-checks` | any project viewer | `CiChecksDto` |
| PUT | `/api/projects/:id/ci-checks/:repoId` | `canEdit` | `SaveCiDefinitionRequest { definition, baseSha256 }` → 202 `{ commandId, sha256 }` |
| DELETE | `/api/projects/:id/ci-checks/:repoId` | org Owner | `?baseSha256=` → 202 `{ commandId }` |
| POST | `/api/projects/:id/ci-checks/:repoId/approve` | org Owner | `{ sha256: string \| null }` → `CiChecksDto` |
| POST | `/api/projects/:id/ci-checks/:repoId/grants` | org Owner | `{ job, secret, granted: boolean }` → `CiChecksDto` |
| POST | `/api/projects/:id/ci-checks/inspect` | `canEdit` | 202 `{ queued, reason? }` ("Check for changes") |

**DTOs** (`packages/shared/src/api/delivery.ts`):

```ts
export const CiStatusSchema = z.enum(['none', 'awaiting_approval', 'approved', 'changed', 'removed']);
export interface CiRepoChecksDto {
  repoId: string | null;            // null: a file for a repository no longer attached
  repoName: string;
  path: string;                     // 'ci/acme__web.yml'
  status: z.infer<typeof CiStatusSchema>;
  covered: boolean;                 // status === 'approved'
  observedSha256: string | null;
  approvedSha256: string | null;
  approvedAt: string | null; approvedBy: string | null;
  definition: CiDefinition | null;          // what is in the vault now (the editor starts from this)
  approvedDefinition: CiDefinition | null;  // what later cards run
  parseError: string | null;
  lint: Array<{ level: 'error' | 'warn'; code: string; message: string }>;
  changes: string[];                        // ciDiff(approved, observed)
  secrets: Array<{ job: string; name: string; granted: boolean }>;
  pendingWrite: { commandId: string; since: string } | null;
  lastWriteError: string | null;
}
export interface CiChecksDto {
  repos: CiRepoChecksDto[];          // one per attached repository (status 'none' when no file), then unattached files
  canEdit: boolean; canApprove: boolean;   // canApprove = org Owner (also grants and removal)
  workstationProblem: string | null;       // why a save cannot go out now, in plain words
}
export const SaveCiDefinitionRequestSchema = z.object({ definition: z.unknown(), baseSha256: z.string().length(64).nullable() });
export const ApproveCiDefinitionRequestSchema = z.object({ sha256: z.string().length(64).nullable() });
export const SetCiSecretGrantRequestSchema = z.object({ job: z.string().min(1).max(60), secret: z.string().regex(SECRET_NAME), granted: z.boolean() });
```

### 5. Web (`apps/web`)

- `api/queries/ci-checks.ts`: `useCiChecks(projectId)`, which refetches every 3 s while some `pendingWrite` is set, plus
  `useSaveCiDefinition`, `useRemoveCiDefinition`, `useApproveCiDefinition`, `useSetCiSecretGrant` and `useInspectCi`.
- `components/delivery/CiChecksBlock.tsx` (new). It is rendered in `pages/ProjectEnvironments.tsx` as
  `<Section id="ci-checks" title="CI checks" sub="Your repositories' own checks, run by Guildwise before a gated release." collapsible>`
  directly after `<RulesSection>` (line 523). Its parts:
  - **Coverage line** (`data-testid="ci-coverage"`): "Checked: acme/web. Not checked: acme/core (no CI checks).
    Waiting for approval: …". It says plainly that a repository with no CI checks is not checked, and that this is not an
    error.
  - **One section per repository** (`data-testid="ci-repo-<slug>"`) with:
    - the repository name and a status chip: Approved / Waiting for the Owner's approval (both `awaiting_approval` and
      `changed`) / Removed, waiting for approval / Not checked;
    - the jobs, each with numbered steps (name and command in monospace), services ("Test Postgres 16") and secrets. A
      secret is shown as "needs the Owner's grant" or "granted". The Owner gets a Grant / Revoke button next to each;
    - when status is `changed`, the "What changed" list (`changes`);
    - **Approve** (Owner only, `canApprove`). It sends `observedSha256`, or `null` for `removed`. It is disabled while there
      are lint errors, and shows the error;
    - **Edit** (for `canEdit`) opens the editor. **Remove CI checks** is for the Owner only.
  - **Editor** (`components/delivery/CiJobEditor.tsx`). It edits a local copy of `definition`:
    - add, rename and remove jobs;
    - per job: working folder, timeout, a "Test Postgres" toggle with a version select, and secret names (a chip input that
      checks `SECRET_NAME`);
    - add, edit and remove steps, with **Move up / Move down** buttons to reorder (accessible and easy to test; no
      drag-and-drop library is needed).
    - Before saving, run `validateCiDefinition` from shared to show the same messages inline. Save sends
      `{ definition, baseSha256: observedSha256 }`. While `pendingWrite` is set, show "Saving to the project vault…". A
      `lastWriteError` is shown in a `Callout`.
  - "Check for changes" (for `canEdit`) calls the inspect route.
- Projects without CI files still see the section, collapsed, with every repository "Not checked" and an
  "Add CI checks" button for editors. Nothing else on the page changes (no `EnvironmentCard` change; "Blocked: CI failing"
  is card 4/5).

### 6. Docs

- `apps/web/src/help/page-help-content.ts`, `/p/:projectKey/environments`: add a control
  `{ name: 'CI checks', text: 'Your repositories' CI steps, one list of jobs per repository, kept in the project vault. Any change waits for the Owner's approval; a repository without CI checks is not checked.' }`.
- `apps/web/src/help/articles/phases.md`: a new `## CI checks {#ci-checks}` section after "Environments: where your app
  runs". It covers: what a job, a step and a service are; where the file lives (`delivery/ci/<repo>.yml` in the project
  vault); approval by the Owner and re-approval on any change; secrets are names and need the Owner's grant per job;
  covered and not checked; nothing runs yet. When cards 3/5 and 4/5 land they describe running and the gate.
- `docs/USER-GUIDE.md` 4.27: one paragraph with the same content.
- `apps/web/src/whats-new/entries/2026-12-<dd>-ci-checks.md` with front matter as in `2026-12-02-workstation-holds-on-desk.md`
  (`audience: all`, `help: /help/phases#ci-checks`).

## How each acceptance criterion maps to the design

| AC | Design |
| --- | --- |
| Two repositories show two sections with jobs, ordered steps and services | `ciChecksDto` lists one entry per attached `project_repos` row; `CiChecksBlock` renders one section each |
| One file per repository under `delivery/`, nothing outside; a literal secret is refused by the same scan | `ciFilePath` → `delivery/ci/<slug>.yml`; runner `ciWrite` checks the exact path, and `saveCiFile` writes and commits only that path; `findSecret` runs on the server (422) and again on the runner |
| New or changed shows awaiting approval; only the Owner approves; approval records the hash; editing one step returns it to awaiting approval | `CiDefinitionObserved` → status table; `approveCiDefinition` checks the org Owner (403 otherwise) and records `sha256`/`vaultCommit`; a changed step changes the serialized bytes, so the sha256 changes and the status becomes `changed` |
| Test Postgres validates; an empty command or a duplicate job is rejected with a clear message | `CiDefinitionSchema` + `parseCiDefinition` / `validateCiDefinition` messages, used by the server (422) and the web form |
| A secret name is a request, shown as "needs the Owner's grant" until granted | `secrets: string[]` in the file; grants only in `ci_secret_grants` (Owner-only events); the DTO has `secrets[].granted` |
| Covered and not-covered repositories; no definition shows "not checked" | `covered` = `approved`; coverage line; status `none` → "Not checked" |
| Help text and a what's-new entry | §6 |

## Tests (what the builder writes)

- **Shared** `packages/shared/test/ci-definition.test.ts`:
  - valid with Postgres;
  - an empty command (message names the job and the step);
  - a duplicate job name (case-insensitive);
  - an unknown service kind;
  - an unknown field (strict);
  - a bad secret name;
  - `serializeCiDefinition` round-trips through `parseCiDefinition`;
  - hash stability: the same definition gives the same `ciFileHash`, and one changed step gives a different one;
  - `ciFilePath` slugs (`acme/web`, GitLab `g/sub/p`);
  - `withoutCiFiles` (only `ci/` files → absent; recipe plus `ci/` → the hash equals the recipe-only `bundleHash`);
  - `ciDiff`.
- **Runner**:
  - `bundle-hash.test.ts`: a `ci/` file does not change the recipe hash (both readers);
  - `recipe-write.test.ts`: a guided write keeps `ci/`, and `recipe.write`/`aom recipe save` refuse `ci/` paths;
  - new `ci-write.test.ts`: writes exactly one path and refuses `../`, `ci/x/y.yml`, a non-`.yml` file, a secret, an
    invalid definition, a repo mismatch and a hash mismatch; `content: null` removes the file; `ciInspect` reports
    sha256, the definition and parse errors.
- **Server** (needs Postgres; see CLAUDE.md):
  - new `ci-checks.test.ts`:
    - save → `ci.write` enqueued with the serialized content and sha256;
    - a literal secret → 422;
    - an invalid definition → 422 with the message;
    - a stale `baseSha256` → 409;
    - an observation → `awaiting_approval`;
    - approval by the Owner records the sha256, and an Admin or member gets 403;
    - a new observation with another sha256 → `changed`;
    - a file gone → `removed`, and approving null → `none`;
    - grant and revoke are Owner-only;
    - a project with two repos and one file → one covered and one `none`.
  - Extend `environments.test.ts` or the delivery tests: an inspect result with `ci/` files from an "old runner" leaves the
    recipe status `approved`.
- **Web** `apps/web/src/components/delivery/CiChecksBlock.test.tsx`:
  - sections per repository;
  - add, edit, reorder and remove steps;
  - an empty command blocks Save with the message;
  - the approval chips;
  - Approve visible only when `canApprove`;
  - the secret shown as "needs the Owner's grant";
  - the coverage line.
- **E2E** (for the tester, `e2e/tests/`): on a two-repository project, define a job for one repository, approve it as
  Owner, edit a step and see "Waiting for the Owner's approval"; the other repository shows "Not checked". The browser
  has been missing in tester shifts (see the ledger), so the unit and component tests carry the evidence.

## Risks

- **Size.** About 1,200–1,600 changed lines across shared, runner, server (migration, events, projection, routes) and
  web. This is a senior build.
- **Old runners on the same vault** (§4 guards). Without the guards, an old workstation could delete `delivery/ci/` on a
  guided save, or report a recipe drift. The server normalizes inspect results and refuses recipe writes and deploys to
  non-capable runners only when CI files exist. Projects without CI files are unaffected.
- **An existing `delivery/ci/` folder** in a vault today would become excluded from the recipe hash, and the recipe would
  show one change for the Owner to approve. This is unlikely (nothing creates it). Mention it in the what's-new entry if a
  project is found with one.
- **Secrets.** The file holds names only. Grants are server records. Card 3/5 must deliver values from the workstation's
  project secrets (`deploy.secret.set`) only to a job with a grant, and should bind that release locally (a held kind or a
  passkey, like `test.recipe_egress`). A server grant alone must not be enough to move a secret into a sandbox.
- **`ci.write` is not held locally.** This was chosen on purpose (see §3). If the owner wants every vault write under
  `delivery/` held, add `'ci.write'` to `ALWAYS_HELD` and to the passkey kinds. This is a one-line change, but every save
  then needs a yes on the workstation.
- **Repository renamed or detached.** The file stays. The block shows it as "not attached", and later cards ignore it.
- **Conflicts with sibling cards.** Card 4/5 edits `recipe.ts`/`gate.ts`/`gate-text.ts`. This card adds only `ci.ts`
  and leaves those files and `ci_unsatisfiable` alone.

## Recommendation

Build option A as designed above. Store `delivery/ci/<repo>.yml` as a reserved sub-folder, excluded from the recipe
bundle and kept on recipe writes, with per-file sha256 approval by the org Owner. The runner writes through the new
`ci.write` and `ci.inspect` commands, which reuse the vault path and secret-scan checks of `DeliveryService`. The server
keeps the read model in `ci_definitions` with events, and the web adds a CI checks block on the Environments page.
