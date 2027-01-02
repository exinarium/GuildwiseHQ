# GWP-270 Try and Approve for deploy recipes written by hand

## Question

When the project vault's `delivery/` holds a recipe written by hand (`recipe.yaml` plus its own scripts, no `setup.json`), the
Environments page shows the "These steps are a script" notice and no environment cards. The Owner cannot review, dry run,
approve or deploy it from the page (the GWP UAT recipe with `deploy-uat.sh` had to be approved through the API). What is
missing, and how do we add review, Dry run, Approve this version and Deploy for such recipes without touching the
setup-screen flow?

## Findings (code as of `fb19fb18`)

What already works and is reused as it is:

| Piece | Where | State for a hand-written recipe |
|---|---|---|
| Approval | `apps/server/src/delivery/recipes.ts` `approveRecipe` | Org Owner only (`ownerOrThrow`), refuses `409 recipe_changed` when `observed_hash !== hash`, refuses lint errors. `guidedEnvsWithoutDryRun` returns `[]` when the project never used the setup screen (no `setup.json`, no `delivery_setup_drafts` row), so no dry run is required. If the project *did* use the setup screen once, it requires dry runs (deliberate: "deleting setup.json must not switch the check off"). Unchanged. |
| Environment status | `apps/server/src/delivery/environments.ts` `viewsOf` / `buildStatus` (`GET /projects/:id/environments/status`, any member) | Already returns one entry per environment of `recipe.parsed` (`custom: true`). But its ladder puts `v?.custom` before `needs_try` / `waiting_approval`, so the card state is always `custom` ("This is a script that was written or edited by hand.") unless updating, failed or changed. `triedState` is `tried` whenever no dry run is *required*, which is wrong for display ("Tried: it would work" without any try). Dry runs are filtered out (`!r.trial && !r.dry_run`), so no dry-run result reaches the page. |
| Dry run on the server | `apps/server/src/delivery/setup.ts` `requestSetupDryRun` (`POST .../delivery/setup/dry-run`) | Already accepts a hand-written recipe: no `setup.json` means `handWritten`, which is org Owner only (plus `projectOwnerOrThrow`). It calls `requestDeployRun({ trial: true, dryRun: true })`. It does not bind the run to the hash the user saw. |
| Trial / dry run path | `apps/server/src/delivery/runs.ts` `requestDeployRunNow` | Trial of an `observed` / `changed_unapproved` recipe uses the observed hash and commit; `runDry = trial && (production \|\| input.dryRun)`. Gates are skipped for trials, the advisory lock `deploy_request:<project>|<env>` serialises requests. |
| Runner | `apps/runner/src/delivery/exec.ts` `DeployExecutor` | Re-reads the bundle at the vault commit, refuses on hash mismatch, sets `AOM_DEPLOY_DRY_RUN=1` from `p.dryRun` (l.485) for any recipe script, redacts every output line (`redactSecrets`), and for a dry run returns `succeeded` after the script exits 0 without health/smoke (l.406). The server stores the tail masked (`maskText`). |
| Dry run never counts as deployed | `runs.ts` `resolveDeployCommit` / `automatedCommitAllowed`, `environments.ts` `buildStatus` | Every "deployed" query filters `NOT trial AND NOT dry_run`. `applyDeployResult` does not wake the CEO for trials. Nothing to add. |
| Deploy | `POST .../delivery/deploy` (org Owner or Admin), web `useDeploy`, `ReleaseSheet` | Works for any approved recipe env (needs `delivery_mode = 'recipe'`, approved and unchanged hash). Pauses, queue and gates are applied by `requestDeployRun`. |

What is missing:

1. **Web cards.** `EnvironmentsBody` renders `EnvironmentCard` only for `allEnvironments(s)`, which reads `s.current.setup` (setup.json) and the draft. A recipe without `setup.json` gives no items; only the Callout `setup-custom` shows.
2. **The text of the recipe and its scripts.** The server only stores `files[{path, mode, sha256}]` and the parsed recipe; it never holds vault file contents. `deploy.scripts` (GWP-96) reads vault files *outside* `delivery/` only (`ownScriptPathProblem` rejects `delivery/`). `DeployExecutor.snapshot()` reads the bundle with contents, but only inside a deploy approval. So a new read-only runner command is needed.
3. **Dry-run result on the card.** The status DTO has no dry-run field; `/delivery/runs` (with `logTail`) is Admin+ only.
4. **Hash-bound dry run.** Nice to have for "tries exactly the version shown"; the existing route has no hash.

The planner's open points are settled by the code, no owner decision needed:
- *Environment list:* from `recipe.yaml` as observed (`delivery_recipes.parsed`, already exposed to every member through `GET /delivery` as `recipe.recipe`).
- *New trial flag for deploy runs:* not needed; `trial: true, dryRun: true` already exist end to end.
- *Who may dry run:* today's rule for a hand-written script is org Owner (and project owner) only (`requestSetupDryRun`: "may not stop at only check"). Keep it; do not widen to Admins. Deploy stays Owner or Admin.

## Options

### Script text

| Option | For | Against |
|---|---|---|
| **A. New read-only runner command `recipe.files`**, polled like `deploy.scripts` | Same pattern as GWP-96 (`requestVaultScripts` / `vaultScriptsResult`, terminal branch in `runner-gateway/handlers.ts`). Reads at the observed vault commit, so the text shown is exactly the observed hash. Nothing persisted beyond the command row. | Needs the vault computer online and a runner update (capability). |
| B. Make `recipe.inspect` send contents and store them on `delivery_recipes` | Works offline later. | Puts every vault script into events and the server database forever (a data-residency change), bloats `DeliveryRecipeObserved`, older runners send nothing. |
| C. Widen `deploy.scripts` to `delivery/` | Reuses a command. | Mixes two meanings; the own-script path rule exists on purpose. |

**Choose A.**

### Dry run

| Option | For | Against |
|---|---|---|
| Reuse `POST .../setup/dry-run` | No server change. | Card brief says not to reuse it for script recipes; no hash binding. |
| **New `POST .../delivery/recipe/dry-run {env, hash}`** calling `requestDeployRun({trial, dryRun, expectHash})` | Leaves the setup-screen route untouched, binds the try to the displayed hash, refuses when the project has a `setup.json` (that flow keeps its own route). | One small route. |

**Choose the new route**, with the same permission rule as today for a hand-written script (org Owner + project owner).

### Card state

Compute the server verdict for hand-written environments in `buildStatus` (server stays the authority for the sentence), with new optional DTO fields. Keep the guided ladder byte for byte.

## Recommendation and design

### 1. Shared (`packages/shared`)

`src/delivery/protocol.ts`:

```ts
export const RECIPE_FILES_CAPABILITY = 'recipe-files:1';
export const RecipeFilesPayloadSchema = z.object({
  projectId: z.uuid(),
  vault: DeployVaultRefSchema,
  /** Read `delivery/` at this vault commit (git); absent for a local vault (the folder as it is). */
  commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
});
export const RecipeFileTextSchema = z.object({
  path: z.string().max(300),            // relative to delivery/
  mode: z.enum(['755', '644']),
  sha256: z.string().length(64),
  size: z.number().int().min(0),
  content: z.string().max(262_144).optional(),   // absent when omitted
  omitted: z.enum(['secret', 'binary', 'too_big', 'total_limit']).optional(),
});
export const RecipeFilesResultSchema = z.union([
  z.object({ ok: z.literal(true), vaultCommit: z.string().nullable(), hash: z.string().length(64),
             files: z.array(RecipeFileTextSchema).max(200) }),
  z.object({ ok: z.literal(false), error: z.string().max(500) }),
]);
```

`src/protocol/runner.ts`: add `'recipe.files'` to the command list and `CommandPayloadSchemas` (next to `'deploy.scripts'`, l.1600 / l.1785).

`src/setup/deploy-api.ts` (or `delivery/protocol.ts`): `RecipeFilesStatusDtoSchema = { commandId, status: pending|done|failed|expired, result: RecipeFilesResult|null, current: boolean, observedHash: string|null }` and `RecipeDryRunRequestSchema = { env: string(1..40), hash: string(64) }`.

`src/delivery/environments.ts` `EnvironmentStatusDtoSchema`, all **optional** (older servers/clients unaffected):

```ts
/** The environment comes from a recipe written by hand (no setup.json). */
handWritten: z.boolean().optional(),
/** A successful dry run of the observed version is required before approval (server rule guidedEnvsWithoutDryRun). */
dryRunRequired: z.boolean().optional(),
/** The newest dry run per target of this environment (any version), newest first. */
dryRuns: z.array(z.object({
  runId: z.uuid(), target: z.string(), status: z.string(), at: IsoTime,
  hash: z.string(), current: z.boolean(),           // hash === observed hash
  summary: z.string().nullable(),                   // or the refusal detail
  logTail: z.string().nullable(),                   // only for an Owner/Admin viewer, else null
})).optional(),
```

### 2. Runner (`apps/runner`)

- `src/delivery/bundle.ts`: export `isText`.
- `src/delivery/service.ts` `DeliveryService.files(p: RecipeFilesPayload): Promise<RecipeFilesResult>` (never throws), inside `vaults.exclusive`:
  - git: `commit = p.commit ?? headCommit(dir)`; `readBundleAtCommit(dir, folder, commit)`; on `BundleError('no_commit')` call `syncNow` once and retry (same as `DeployExecutor.loadBundle`). Local: `readBundleFromDir(<folder>/delivery)`.
  - `hash = bundle.hash` (the same `bundleHash` the approval uses; `delivery/ci/` is already excluded).
  - per file: binary (`!isText`) → `omitted: 'binary'`; `findSecret(text)` → `omitted: 'secret'` (the lint already blocks approval then); larger than 256 KiB → `too_big`; stop adding content after 1.5 MiB total → `total_limit`. Order: `recipe.yaml` first, then by path.
  - Read-only: no write, no commit, no network except the optional `syncNow`.
- `src/runner.ts`: announce `RECIPE_FILES_CAPABILITY` (list near l.3065); dispatch `else if (command === 'recipe.files') done(true, await this.delivery.files(CommandPayloadSchemas['recipe.files'].parse(payload)))` next to `deploy.scripts` (l.6058).
- No change to `exec.ts`: `AOM_DEPLOY_DRY_RUN`, redaction, the per-run marker and the dry-run early return already do what the card asks. A runner test still pins it (test plan).

### 3. Server (`apps/server`)

`src/delivery/recipes.ts` (or a new `src/delivery/recipe-review.ts`, preferred to keep recipes.ts small):

```ts
export const RECIPE_FILES_TTL_MS = 5 * 60_000;
/** Any member who sees the project may read the files (they already see the parsed recipe through GET /delivery). */
export async function requestRecipeFiles(ctx, user, projectId): Promise<{ commandId: string; hash: string }>
  // loadVisibleProject; row = loadRecipeRow; !row?.present || !row.observed_hash -> 404 no_recipe
  // vault = projectVault (409 no_vault); ws = workstationForVault (409 no_workstation)
  // capability check on ws (RECIPE_FILES_CAPABILITY) -> 409 runner_outdated "Update Guildwise on <name> to show the files here."
  // dedupe: a recipe.files command for this project with payload->>'expectHash' = observed_hash that is pending/sent,
  //   or done and created within RECIPE_FILES_TTL_MS -> return its id (members cannot flood the computer)
  // enqueue 'recipe.files' { projectId, vault, commit: storage==='git' ? observed_commit : undefined, expectHash: observed_hash }
  //   expires in RECIPE_FILES_TTL_MS; deliverPending(ws)
export async function recipeFilesResult(ctx, user, projectId, commandId): Promise<RecipeFilesStatusDto>
  // loadVisibleProject; row of runner_commands WHERE id AND type='recipe.files' AND payload->>'projectId'
  // same status mapping as vaultScriptsResult; on done parse RecipeFilesResultSchema
  // current = result.hash === loadRecipeRow().observed_hash
  // if done && !current && result.hash !== payload.expectHash: void requestRecipeInspect(ctx, projectId) (the vault moved)
```

`expectHash` is an extra payload key; the runner schema ignores unknown keys (zod object strips) — or add it to the payload schema as optional; either is fine.

`src/runner-gateway/handlers.ts` l.904: add `cmd?.type === 'recipe.files'` to the terminal branch that stores `result` on the row.

`src/delivery/runs.ts`: add `expectHash?: string` to `RequestDeployInput` (server-internal, set only by the new route). In `requestDeployRunNow`, right after `hash` is chosen for a trial: `if (input.expectHash && hash !== input.expectHash) throw conflict('recipe_changed', 'the recipe changed since you looked at it: review the new version')`. This check is inside the advisory lock, so the try runs exactly the version on screen.

New dry-run function (next to `requestSetupDryRun`, which stays unchanged):

```ts
export async function requestRecipeDryRun(ctx, user, projectId, env, hash) {
  const p = await projectOwnerOrThrow(ctx, user, projectId);
  if ((await orgRoleOf(ctx.pool, user.id, p.org_id)) !== 'owner')
    throw forbidden('this script was written by hand and may not stop at "only check": only the Owner can dry run it');
  const row = await loadRecipeRow(ctx.pool, projectId);
  if (!row?.present || !row.observed_hash) throw notFound('this project has no delivery recipe');
  if (DeliverySetupSchema.safeParse(row.setup ?? null).success)
    throw conflict('use_setup_dry_run', 'this environment is set up on the setup screen: use Try it without changing anything');
  if (row.observed_hash !== hash) throw conflict('recipe_changed', 'the recipe changed since you looked at it: review the new version');
  return requestDeployRun(ctx, { projectId, env, trigger: 'request', trial: true, dryRun: true, expectHash: hash,
    requester: { kind: 'owner', id: user.id, name: user.displayName, provenance: 'session' } });
}
```

`src/routes/delivery.ts`:
- `POST /api/projects/:id/delivery/recipe/files` → 202 `requestRecipeFiles`
- `GET /api/projects/:id/delivery/recipe/files/:commandId` → `recipeFilesResult`
- `POST /api/projects/:id/delivery/recipe/dry-run` body `RecipeDryRunRequestSchema` → `requestRecipeDryRun`
- Approve and Deploy: existing routes, unchanged.

`src/delivery/environments.ts`:
- `EnvView` gets `handWritten: boolean`: `false` for setup views, `true` for the recipe-only branch of `viewsOf`.
- `environmentsStatus` passes a viewer flag `canSeeLogs = orgRole in (owner, admin)` into `buildStatus(ctx, project, viewer)`; `orgLive` keeps the default (`false`).
- `buildStatus`, for `v?.handWritten` only (guided views untouched):
  - one extra query: newest dry run per target: `SELECT DISTINCT ON (env, target_name) id, env, target_name, status, hash, summary, refusal_detail, log_tail, created_at, finished_at FROM deploy_runs WHERE project_id=$1 AND dry_run ORDER BY env, target_name, created_at DESC`.
  - `triedHere = dryRuns.some(r => r.current && r.status === 'succeeded')`; `dryRunRequired = dryMissing.includes(name)`.
  - Ladder: keep `updating`, `cannot_reach`, `needs_answer`, `ciHold`, `ownScript`, `failed`, `changed` as they are; then **skip the `v?.custom` branch for hand-written**; then:
    - `approvalBase !== 'approved' && dryRunRequired` → `needs_try`, "Try it with a dry run before the Owner approves it."
    - `approvalBase !== 'approved'` → `waiting_approval`, text `triedHere ? 'Dry run of this version succeeded. Waiting for the Owner to approve it.' : 'Waiting for the Owner to approve this version. A dry run is optional.'`
    - the rest (`blocked`, `unhealthy`, `healthy`, `ready`) as today.
  - `triedState` for hand-written: `triedHere ? 'tried' : 'needs_try'` (display only; the requirement is `dryRunRequired`).
  - Output `handWritten: true`, `dryRunRequired`, `dryRuns` (`logTail` only when `viewer.canSeeLogs`, else `null`; stored text is already masked).
- `TRIGGER_TEXT`, roles, `appUrl` as today.

Nothing changes in `approveRecipe`, `guidedEnvsWithoutDryRun`, `requestSetupDryRun`, the deploy route or the projections.

### 4. Web (`apps/web`)

Queries:
- `api/queries/delivery.ts` (or new `api/queries/recipe-review.ts`):
  - `useRecipeFiles(projectId, observedHash | null)`: same shape as `useVaultScripts` (start query keyed on `[projectId, observedHash, round]`, poll the result every 1.5 s up to 40 times; `refresh()`); disabled when `observedHash` is null. A new observed hash starts a new read by itself.
  - `useRecipeDryRun(projectId)`: mutation `{env, hash}` → `POST .../delivery/recipe/dry-run`; invalidates `setupKey`, `statusKey`, `deliveryKey`.
  - Do not touch `useSetupDryRun`.
- `api/queries/environments.ts`: `EnvStatusDto` gains `handWritten?`, `dryRunRequired?`, `dryRuns?`; `adaptStatus` copies them; `useEnvStatus.refetchInterval` returns 3000 when any `dryRuns[].status` or `lastRun.status` is `queued`/`running`.

Components:
- New pure model `components/environments/recipe-card.ts` (no React; unit tested):
  `recipeCardInfo({ s, delivery, env, status, files, viewer })` → `{ label, role, chip, sentence, versionHash, approval: { state: 'not_approved'|'approved'|'approved_other', text }, tried: { state: 'not_tried'|'running'|'succeeded'|'failed'|'refused'|'older_version', text, required }, dryRun: { show, enabled, reason }, approve: { show, enabled, reason }, deploy: { show, enabled, reason, mode: 'direct'|'release_sheet' } }`.
  - `versionHash` = `files.result.hash` when loaded and `files.current`, else `delivery.recipe.observedHash` (shown, but Approve stays off).
  - Approve enabled only when: viewer is org Owner (`s.canApprove`); files loaded, `current`, and `files.hash === delivery.recipe.observedHash`; no lint error (`s.current.lint`); `s.current.dryRunMissing` empty; not already approved at this hash. Reasons in plain words, e.g. "Only the Owner can approve this version.", "Load the files first: approval binds to what you read.", "A newer version is in the vault: review it first.", "Fix the problems listed above first.", "Dry run <env> first (this project used the setup screen before)."
  - Dry run enabled only for the org Owner who is the project owner (`s.canApprove && s.canEdit`), when the recipe is present and files are current; otherwise "Only the Owner can dry run a script written by hand."
  - Deploy shown for `s.canRelease`; enabled only when `status.approvalState === 'approved'`, `s.deliveryMode === 'recipe'`, not updating; reasons: "Approve this version first.", "Releases are paused: turn them on at the top of the page.", "An update is running." Live role → `release_sheet` (opens `ReleaseSheet`, which uses `useDeploy`), else `direct` (`useDeploy({ env })`), the same split as the setup-screen card ("Update now" vs "Release").
  - `approval.state`: `approvalState` `approved` → "Approved: this version"; `changed` / `delivery.recipe.approvedHash && approvedHash !== observedHash` → "Approved version `abc1234` differs from this version `def5678`: needs your approval"; else "Not approved yet".
- New `components/environments/ScriptViewer.tsx`: `<pre tabIndex={0} aria-label={path} className="max-h-[60vh] max-w-full overflow-auto whitespace-pre rounded-control bg-sunken p-3 font-mono text-xs">{content}</pre>` inside a `min-w-0` wrapper. Text is a React child only (escaped); never `dangerouslySetInnerHTML`, never a link or HTML render. Omitted files show why ("Not shown: it looks like it holds a secret" / "binary file" / "too big to show here").
- New `components/environments/RecipeEnvCard.tsx` (`<li className="min-w-0 ...">`, `data-testid="recipe-env-card-<env>"`):
  - Header: label (`status.label ?? env.name`), role badge, chip.
  - Facts (`dl`, same grid as EnvironmentCard): Place (`env.targets` with `placeOfEnv`), Updates (`status.updates`), Released by, Rules (`status.rules`), Secrets (names only), Settings file (`envFile` path only).
  - **Version**: short hash + full hash in a copy row (`break-all`), `data-testid="recipe-hash-<env>"`; approval line; tried line (`data-testid="recipe-tried-<env>"`), "Not tried yet (optional)" unless required.
  - **What runs**: the env entry of `recipe.yaml` as structured fields plus "Show recipe.yaml" (`ScriptViewer`); the script `env.script` (open by default on desktop, a `Disclosure` on phones is fine) and `env.smoke`; "Other files of this version" (every other bundle file, collapsed), because one approval covers the whole folder.
  - Lint items for this env (and env-less ones) as a warning list.
  - Files loading / failed / outdated runner / offline computer: a Callout with "Load again" (`files.refresh()`).
  - Dry-run block: newest `dryRuns` (status, when, version short hash, summary), and the log in a `ScriptViewer` when `logTail` is present (Owner/Admin).
  - Actions row: `flex flex-col gap-2 sm:flex-row`, buttons `w-full sm:w-auto` (min 44 px tall): **Dry run** (`recipe-dry-run-<env>`), **Approve this version** (`recipe-approve-<env>`), **Deploy** / **Release** (`recipe-deploy-<env>`). A disabled button gets `aria-describedby` to its reason line (`recipe-<action>-reason-<env>`). Non-Owner sees Approve disabled with "Only the Owner can approve this version."
  - Approve dialog: "One approval covers every environment of this recipe: uat, prod." + `delivery.recipe.changes` (what changed since the last approval) + the full hash; confirm calls `useApproveRecipe().mutate(card.versionHash)`. On `ApiError` with code `recipe_changed`: close the dialog, show a Callout "The recipe changed in the vault after you loaded it. Nothing was approved. Review the new version below." (`recipe-changed-<env>`), invalidate `deliveryKey`, `setupKey`, `statusKey` and call `files.refresh()`. Same handling for the dry-run route's `recipe_changed`. On success the hooks' invalidation re-renders the card as approved (no reload).
  - Deploy result: toast `r.message`; when a run comes back `waiting_release` say "Waiting for release: open Releases"; a refused run shows its detail. Paused releases and the queue state come from `status` (`waitingRelease`, `state`), as on the setup-screen card.
- `pages/ProjectEnvironments.tsx` (`EnvironmentsBody`):
  - `const handRecipe = s.current.custom ? delivery.data?.recipe : null` and `const recipeFiles = useRecipeFiles(projectId, handRecipe?.observedHash ?? null)` (one read for all cards).
  - Inside `setup-envs`, after `TestCopiesCard`: when `handRecipe?.recipe`, render one `RecipeEnvCard` per `handRecipe.recipe.environments`; then the existing `items` loop but **skip draft items whose name is in the recipe** (avoids two cards with one name; the "You have unfinished changes" Callout still points at the draft).
  - Callout `setup-custom` stays (same test id) with new wording: "These environments run scripts written by hand. Review each one below, try it with a dry run and approve the version. DevOps can also turn them into guided steps."
  - `labelOf` and `liveEnvs` include recipe envs (`status.label`, `status.role`) so the Rules/History sections name them.
- `EnvironmentCard.tsx`, `model.ts` (`cardInfo`, `allEnvironments`), `useSetupDryRun`, `EnvReview`, `OwnScriptPicker`: **no change**.

### 5. Docs

- `docs/USER-GUIDE.md` 4.27: new paragraph **"A recipe written by hand."** after "Approving.": one card per environment of `recipe.yaml`; what the card shows (place, rules, secret names, the version hash, the recipe entry, the full text of the script and the other files, approval and dry-run state); **Dry run** (Owner only; runs the script with `AOM_DEPLOY_DRY_RUN=1`, the script decides what a dry run means, the result and the log show on the card with secrets hidden, a dry run is never a release); **Approve this version** (Owner only, the exact hash shown, one approval covers every environment of the recipe, no dry run needed unless the project used the setup screen before; if the vault changed in between, nothing is approved and the card shows the new version); **Deploy** (Owner or Admin, only for the approved version, follows the Releases switch, the queue and the rules; a live site opens the release sheet). Replace "A recipe written by DevOps or by hand without a setup is shown as a script too." (l.1954) with a pointer to that paragraph. Mention that the card needs Guildwise on the vault computer to be new enough and online to show the files.
- `docs/design/environments-ux.md` H: one bullet for hand-written recipes (optional dry run, Owner-only try, hash-bound approve).
- Optional: `apps/web/src/help/page-help-content.ts` Environments entry, one sentence (builder's call).

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Hand-written recipe with UAT/`deploy-uat.sh` shows a card; the notice no longer means "nothing to act on" | `RecipeEnvCard` per `delivery.recipe.recipe.environments` in `EnvironmentsBody`; new Callout wording; server `handWritten` state ladder |
| Several environments → one card each | Same loop; server `viewsOf` already returns each |
| Card shows the env's recipe content, full script text, hash, approval state | `recipe.files` runner command → `requestRecipeFiles`/`recipeFilesResult` → `useRecipeFiles` → `ScriptViewer`; `recipeCardInfo.approval` |
| Owner approves exactly the displayed hash; card updates without reload | Approve posts `files.result.hash` (only when `current` and equal to `observedHash`); existing `approveRecipe`; `useDeliveryMutation` invalidation |
| Vault changed between load and Approve → refused, reason shown, new hash and content shown | `approveRecipe` `409 recipe_changed`; card Callout + invalidation + `files.refresh()`; new observed hash restarts `useRecipeFiles` |
| Non-Owner has no working Approve, told why; server refuses | Disabled button + reason; `ownerOrThrow` unchanged |
| Dry run runs the script with `AOM_DEPLOY_DRY_RUN=1`; card shows running/succeeded/failed and the log, redacted | `requestRecipeDryRun` → `requestDeployRun({trial, dryRun, expectHash})` → `DeployExecutor` (l.485); `dryRuns` on status with masked `logTail`; 3 s poll while running |
| Approval possible without any dry run | `guidedEnvsWithoutDryRun` unchanged (returns `[]` for never-guided projects); `recipeCardInfo` only blocks on `s.current.dryRunMissing` |
| Deploy only for an approved current hash; run shows like setup-screen deploys; paused/queued said | `deploy` action rules; `useDeploy`/`ReleaseSheet`; `status.lastRun`/`waitingRelease`/`updating`; pause from `s.deliveryMode` |
| Setup-screen environments unchanged, incl. dry-run requirement | No change to `EnvironmentCard`, `cardInfo`, `requestSetupDryRun`, guided branch of `buildStatus` (guard on `handWritten`) |
| 375 px usable | `min-w-0` card, stacked full-width buttons, `ScriptViewer` scrolls inside (`overflow-auto whitespace-pre max-w-full`), hash `break-all` |
| USER-GUIDE 4.27 | Section 5 above |

## Risks

- **Vault computer offline or runner too old:** files cannot load, Approve stays off with the reason (approval binds to what was read). Deploy and Dry run still work (they do not need the text on the page). The capability check gives a clear "update Guildwise" message.
- **Local vault moved on:** the read hashes differently from the observed hash; `current: false`, the server asks for an inspect, the card says "the files changed, checking again". No wrong approval is possible: `approveRecipe` compares with `observed_hash`.
- **Runner local approval for `docker: true` envs:** a dry run may wait for a held approval on the workstation; the card shows it as queued (existing behaviour of trials).
- **A project that used the setup screen once and then deleted `setup.json`:** dry runs are required by the existing server rule; the card says so (`dryRunRequired`), it does not invent or drop the rule.
- **Content size:** capped per file (256 KiB) and in total (1.5 MiB); bigger files are listed with their hash and "too big to show here".
- **Security:** text rendered only as React text children; secret-flagged files are not sent at all; secret values never exist in the vault (names and an env file path only); logs are redacted on the runner and masked on the server; `logTail` only for Owner/Admin viewers. Members already see the parsed recipe via `GET /delivery`, so showing the files to members is not a widening; the dedupe keeps one runner read per hash per 5 minutes.
- **Overlap with GWP-96:** merged; this design does not touch its files except reading `ownScript` status as it is.

## Test plan (builder: unit; tester: E2E)

- **shared:** schema round-trips for `RecipeFilesResultSchema`, status DTO with and without the new optional fields.
- **runner** (`test/recipe-files.test.ts`): git vault at a commit and local folder; hash equals `bundleHash`; secret file omitted with `omitted: 'secret'`; binary and too-big omitted; `delivery/ci/` excluded. `test/deploy-dry-run-env.test.ts` (or extend the existing exec test): a recipe script that echoes `AOM_DEPLOY_DRY_RUN` and a registered secret; result `succeeded`, tail shows `AOM_DEPLOY_DRY_RUN=1` and the secret redacted; no health check run.
- **server:** `requestRecipeFiles` dedupe, capability refusal, visible-project check, `recipeFilesResult` `current` and inspect-on-drift; `requestRecipeDryRun`: Owner ok, Admin/member 403, `setup.json` present 409 `use_setup_dry_run`, wrong hash 409, `expectHash` mismatch inside `requestDeployRun` 409, run has `trial` and `dry_run`; `buildStatus` for a hand-written recipe with one and two environments (state `waiting_approval`, `handWritten`, `dryRuns`, `logTail` null for a member), and guided envs unchanged (existing tests stay green); approval: Owner with matching hash ok, non-Owner 403, mismatch 409, hand-written approved with no dry run, setup-screen env without dry run still `dry_run_required`; a succeeded dry run does not set `current`/deployed commit.
- **web:** `recipe-card.ts` table tests (each disabled reason, approval states, deploy mode by role); `RecipeEnvCard` renders recipe, script and hash; Approve disabled for non-Owner with the text; Deploy disabled until approved; `recipe_changed` shows the Callout and refreshes; `EnvironmentCard` existing tests unchanged.
- **E2E** (tester, new spec, e.g. `e2e/tests/environments-recipe-script.spec.ts`): seed a project whose vault `delivery/` holds `recipe.yaml` with `uat` running `deploy-uat.sh` and no `setup.json`; Owner: card, read script, Dry run (log shows the dry-run flag), Approve this version, Deploy starts a run; non-Owner: no working Approve; same at 375×812 with `document.documentElement.scrollWidth <= 375`; existing `environments.spec.ts` / `deploy-setup*.spec.ts` stay green. No existing spec needs a change (none references `setup-custom`). Note the ledger: tester shells may lack the Playwright browser; earlier decisions waived E2E in that case.
- **Manual:** GWP UAT recipe from a phone.
