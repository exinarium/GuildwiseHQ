# N14b. Test site from the Environments page: use the project's own deploy script from the vault, approved by hash

## The question

Some projects already have a deploy script that knows their build (for example `deploy/gwp/deploy-uat.sh` in the project
vault). The test-site setup on the Environments page should be able to run that script instead of the generated
`scripts/<env>.sh`. The approval pins the script by its content hash. The runner checks the hash right before each deploy
and refuses on a mismatch. The script gets the same deploy environment as a generated script. Health check and rollback
must work as well as they do with the generated script.

This report covers how that fits the recipe model, the approval and the runner, and how to build it.

## Short answer

- **Pin by reference, not by copy.** The setup and `recipe.yaml` of the environment hold `ownScript: { path, sha256 }`.
  `recipe.yaml` is in the approved bundle, so the Owner's approval hash (and every local deploy pin, which contains the
  recipe hash) covers the script hash with no change to the bundle hash, `deployPinHashes` or the approval flow.
- **The runner re-reads the vault file right before it runs.** For a git vault it syncs (best effort), then reads the
  file as committed at the clone's HEAD. For a local vault it reads the file from disk. It hashes the bytes it read and
  compares them with the pinned hash. On a mismatch the deploy is refused (`script_changed:<path>`) before the checkout,
  the `started.json` marker or any process. On a match the runner writes **those same bytes** to the run folder and runs
  that copy, so there is no gap between the check and the run.
- **Rollback stays with Guildwise: the generated script becomes a thin wrapper.** Today rollback lives inside the
  generated script (`on_exit` puts the previous image back when anything fails after the switch). The runner itself
  never rolls back. An arbitrary script cannot be trusted to do that, so `compileSetup` emits a wrapper for an own-script
  environment. The wrapper takes the same lock, runs the same origin check and records the running image of each service
  the script updates. It then runs the verified copy and does the same health wait. On a non-zero exit, a timeout or a
  failed health check it puts the previous image of each changed service back with the same `rollback.yml` mechanism.
  The wrapper also re-checks the hash (defence in depth, and it stops an old runner that does not know the feature).
- **Scope: a Docker app on this computer** (the test site case and the Guildwise-Cloud UAT on devbox). ssh and direct
  (no Docker) environments get a validation message ("not available for apps on a server yet"). The rollback mechanism
  above only works locally.
- **Backward compatible.** No `ownScript` means byte-identical `setup.json`, scripts, `recipe.yaml` and hash, so existing
  approvals stay valid. `SETUP_GENERATOR` is not bumped.

## Findings

### 1. How a deploy is approved and run today

- `delivery/` of the project vault (`<folder>/delivery/`, `folder` = `projects/<key>`) is the **bundle**:
  `recipe.yaml`, `setup.json`, `scripts/<env>.sh`. `bundleHash` hashes the sorted listing of `path\0mode\0sha256`
  (`packages/shared/src/delivery/recipe.ts:176`). From a git vault the bundle is read **at a commit** with
  `git ls-tree`/`cat-file`, never from the working tree (`apps/runner/src/delivery/bundle.ts:84`).
- The Owner approves one exact bundle hash (`approved_hash` on the recipe row). `deploy.exec` carries `hash` and
  `vaultCommit`. `DeployExecutor.execute` re-reads the bundle and refuses `hash_mismatch` before it does anything else
  (`apps/runner/src/delivery/exec.ts:276`).
- The local gate pins `deployPinHashes(p)`, which contains `recipeHash: p.hash` (`apps/runner/src/policy/deploy-pin.ts:26`).
  So **any field added to `recipe.yaml` is already covered by both approvals.** Adding a field to the pin `core` would
  change every existing pin hash and break existing approvals (a constraint violation), so the pin must not change.
- The setup compiler is pure and deterministic (`packages/shared/src/delivery/setup-compile.ts`). The server recompiles
  the stored setup to detect hand edits (`currentGeneratedHash`, `apps/server/src/delivery/setup.ts:483`). A setup field
  that is compiled into the wrapper therefore takes part in hand-edit detection with no special case.
- `recipe.write` writes generated files only inside `delivery/` and refuses any other path
  (`apps/runner/src/delivery/service.ts:114`). That is right: the own script stays where it is and is **referenced**.

### 2. Where rollback actually lives

- The generated local script records `PREVIOUS` (the running image), sets `SWITCHED=1` before
  `up -d --build --no-deps`, and on any early end (`on_exit`, TERM, INT) writes `$WORK/rollback.yml`
  (`services: <svc>: image: <previous>`) and runs `dc -f rollback.yml up -d --no-build --no-deps <svc>`
  (`setup-compile.ts:259` `localGuard`). The health wait happens in the script too (`localTail`).
- The runner only probes health after the script and reports `failed`. It does not roll back (`exec.ts:363`). The
  server's "rollback" is a manual redeploy of an older commit (`requestRollback`, `environments.ts:1123`).
- So "rollback on failure as today" means **the script must contain the rollback**. An own script that the runner just
  runs would weaken it. Hence the wrapper.

### 3. The vault, the paths and what exists to read a file

- One project vault per project (`vaults.project_id`, `apps/server/src/delivery/recipes.ts:56`). The project's folder
  inside it is `projects/<key>` (or `vault_folder` / `vault_dir`). The card's example `deploy/gwp/deploy-uat.sh` is not
  under `projects/`, so paths are **vault-root-relative**.
- `isSafeVaultPath` (`packages/shared/src/vaults/index.ts:123`) refuses absolute paths, `..`, empty segments and `.git`.
- `vaultFileHasHash` (`apps/runner/src/vaults/write.ts:98`, named in the brief) hashes the **working-tree** file. It is
  meant for document uploads. Do not use it here: for a git vault it would accept an edit nobody committed, which
  breaks the bundle rule ("an edit nobody committed cannot change what was approved"). Use a reader that works like
  `readBundleAtCommit` (git) or `readBundleFromDir` (local, symlinks refused).
- There is no command today that lists or reads vault files for the web. The `runner.diagnostics` pattern (a runner
  command whose answer is stored on `runner_commands.result` and polled, `apps/server/src/runner-gateway/handlers.ts:825`)
  fits a vault script listing.

### 4. Environment, secrets and masking already in place

`scriptEnv` (`exec.ts:408`) gives every script `AOM_DEPLOY_COMMIT`, `AOM_DEPLOY_CHECKOUT`, `AOM_DEPLOY_ENV`,
`AOM_DEPLOY_PROJECT_ID`, `AOM_DEPLOY_TARGET`, `AOM_DEPLOY_HOST`, `AOM_DEPLOY_SSH` (when the target has a key),
`AOM_DEPLOY_APP_URL`, `AOM_DEPLOY_DRY_RUN` and `AOM_DEPLOY_ENV_FILE`, plus the recipe's secrets by name. For a target that
requires a signed runner (R30) it also sets `RUNNER_RELEASE=own-key`, `AOM_RUNNER_RELEASE_PUBKEY` and
`AOM_DEPLOY_RUNNER_RELEASE_DIR`, which is exactly what the Guildwise-Cloud Dockerfile needs. The working directory is the
checkout. Secret values are registered with `registerSecret`, every output line goes through `redactSecrets`, and the
server stores `logTail` through `maskText` (`runs.ts:1480`). A child process of the script inherits all of it.
**Nothing new is needed for masking, as long as the own script runs as a child of the wrapper under the same
`runScript`.**

### 5. Old runners

`RecipeEnvInput` is a non-strict `z.object`, so an older runner silently drops an unknown `ownScript` field. It would run
the wrapper without verifying or providing the copy. The wrapper therefore refuses to run without
`AOM_DEPLOY_OWN_SCRIPT`, and the server gates publishing on a new capability (as it does for `deploy-setup:2` and
`deploy-direct:1`).

## Options

| | Approach | Hash check "before each deploy" (AC3) | Rollback as today (AC5) | Change size | Verdict |
|---|---|---|---|---|---|
| A | **Reference** `ownScript {path, sha256}` in setup + recipe. The runner re-reads and hashes the vault file at deploy time and runs the verified copy through a generated **wrapper** that keeps lock, origin check, health wait and rollback | Yes: the runner reads the current file, so a later vault edit is refused | Yes: the wrapper rolls back each listed service | Medium: shared model + compiler, runner reader + check, one new runner command, web picker | **Recommended** |
| B | **Copy** the vault script into `delivery/scripts/own-<env>.sh` at publish. The bundle hash covers it, and it runs like a hand-written script | No: a later edit of the vault file is invisible (the old copy keeps running). It would need A's check anyway to meet AC3 | Only with a wrapper as in A | Medium, and two copies of the script drift | Rejected |
| C | A without the wrapper: the runner runs the own script directly, and the script must roll back by itself (a documented contract) | Yes | **No**: rollback depends on the customer's script. The constraint says it must not get weaker | Small | Rejected |
| D | A, but rollback as an automatic server-side redeploy of the previous commit with the same own script | Yes | Weak: a broken script (test plan step 3) also breaks the rollback run, and a rebuild takes minutes | Medium, plus new server orchestration | Rejected |

Smaller choices:

- **Where to read the file in a git vault:** at the **clone's HEAD after a best-effort sync**, not at `p.vaultCommit`.
  `vaultCommit` is the commit the recipe was approved at, and at that commit the script still has its old content, so
  AC3 ("vault script changes after approval → refused") could never trigger. Committed content only (`git cat-file`),
  never the working tree.
- **Pin field in `deployPinHashes`: no change.** The recipe hash already covers the pinned sha256. Adding the field
  would invalidate every existing local pin.
- **Mode `'own'` vs a field:** keep `mode: 'guided'` and add an optional `ownScript`. A new enum value would make
  `parseSetupText` fail on older runners and servers (the whole setup would then read as "custom").
- **Dry run of the own script:** the wrapper **never** runs the own script when `AOM_DEPLOY_DRY_RUN=1`. Nobody can
  promise a customer's script honours "only check". The try still proves the hash check, the secrets, the lock, the
  origin check, the compose services and the database reachability, and it prints `would: run <path> <args>`.

## Design (option A)

### Data model (packages/shared)

`packages/shared/src/delivery/setup.ts`:

```ts
/** A file of the project vault, vault-root-relative: no leading /, no .., no hidden segment (.git, .claude, ...). */
export const VaultScriptPathSchema = z
  .string().min(1).max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/, 'a file in the project vault, like deploy/gwp/deploy-uat.sh')
  .refine((p) => isSafeVaultPath(p) && !p.split('/').some((s) => s.startsWith('.')),
    'a file inside the project vault (no leading /, no .., no hidden folders)');
const OwnScriptArg = z.string().max(200).regex(/^[A-Za-z0-9._/:=@+,%-]*$/, 'letters, digits and . _ / : = @ + , % - only');
export const OwnScriptSchema = z.object({
  path: VaultScriptPathSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Fixed arguments (no templates: the script reads AOM_DEPLOY_* from its environment). */
  args: z.array(OwnScriptArg).max(10).default([]),
  /** Other compose services the script updates; with app.service they are rolled back on failure. */
  services: z.array(ServiceNameSchema).max(10).default([]),
});
// SetupEnvSchema: ownScript: OwnScriptSchema.optional(),
```

`validateEnvShape` (new branch, before the Docker checks, only when `e.ownScript`):
- `hosting` must be `this_computer` and `runtime` must not be `direct`: "Your own deploy script is available for apps on
  this computer for now."
- steps ⊆ {`db_backup`} (at most once). Any other step: "Your own script does the update: remove the step X."
  `compose_up_local` is not required.
- N14a build settings (`app.build`, `app.alsoRebuild`) must be absent: "Build settings belong to Guildwise's steps, not
  to your own script."
- `ownScript.services` must not repeat `app.service`.
- The existing rule stays: rollback needs an http health check.

`packages/shared/src/delivery/recipe.ts`:
- `RecipeEnvInput.ownScript: z.object({ path: VaultScriptPathSchema, sha256: hex64 }).optional()`. Re-export or move
  `VaultScriptPathSchema` so `recipe.ts` does not import `setup.ts` in a cycle. `setup.ts` already imports `recipe.ts`,
  so put the schema in `recipe.ts` (or a new `own-script.ts`) and import it in `setup.ts`.
- `RecipeEnv.ownScript?: { path: string; sha256: string }`. `normalizeRecipe` copies it only when present.
- `LintItem.code` adds `own_script_missing`, `own_script_changed`, `own_script_path`, `own_script_no_shebang`
  (all `error`). A secret found in the own script reuses `secret_in_file` with `path` = the vault path.
- `LintInput.ownScripts?: Array<{ path: string; sha256: string | null; secret?: string | null; shebang?: boolean }>`
  (the runner fills it in at inspect). `lintRecipe` compares each env's pin with it.
- New pure helpers (new file `packages/shared/src/delivery/own-script.ts`, exported from `index.ts`):
  - `ownScriptPathProblem(path, projectFolder): string | null`: refuses anything inside `<projectFolder>/delivery/`
    (that is the bundle: use "custom" for it), anything failing `VaultScriptPathSchema`, and more than 200 characters.
  - `OWN_SCRIPT_ENV_NAMES`: the list of variables the script gets (finding 4 plus the two new ones below). One source
    for the preview, the runner's approval text and the docs.
  - `ownScriptPreview(env, secretNames): { path, sha256, command, cwd, env: string[] }`: `command` is
    `"$AOM_DEPLOY_OWN_SCRIPT" 'arg1' ...` (shq'd), `cwd` is "the checkout of the commit being deployed", and `env` lists
    the names, with secrets as `NAME=****`. Values never reach the server, so nothing can leak here.
  - `refusalText(refused)`: `script_changed:<p>` → `script changed since approval, approve again (<p>)`,
    `script_missing:<p>` → `the deploy script <p> is not in the vault any more: pick it again and approve`.
  - `DEPLOY_OWN_SCRIPT_CAPABILITY = 'deploy-own-script:1'` (next to the other capabilities in `probe.ts`).

`protocol.ts`:
- `DeployVaultRef` **does not change.** The brief names it, but the vault id and storage it carries are all the runner
  needs. The path lives in the recipe, which the hash covers. Keeping the ref unchanged keeps `deployPinHashes`
  identical.
- New command `deploy.scripts` (payload `{ projectId, vault: DeployVaultRef, path?: VaultScriptPath }`, result
  `{ ok: true, vaultCommit, files: Array<{ path, size, sha256, executable, shebang, secret: string|null }>,
  file?: { path, sha256, content?: string } } | { ok: false, error }`). Add it to the command name list and
  `CommandPayloadSchemas` (`packages/shared/src/protocol/runner.ts`). `content` is omitted when the secret scan flags
  the file or it is binary.
- `DeployExecResult` needs no change (`refused` is a free string, like `missing_secret:NAME`).
- `RecipeInspectResult` needs no change: the own-script findings travel as lint items.

### The wrapper (packages/shared/src/delivery/setup-compile.ts)

`compileEnvScript`: `env.ownScript ? ownScriptWrapper(setup, env) : ...` (before the hosting switch). `recipeEnv` adds
`ownScript: { path, sha256 }` only when set. Without it the output stays byte-identical (golden test first).

The wrapper reuses `header`, `commonFunctions`, `healthFunctions`, `lockBlock` (**same lock name** as the generated
script of that env, so a generated deploy and an own-script deploy of one env can never overlap), `originCheck(...,
'temporary_override')`, `healthUrlCheck`, `commitChecks` (TAG unused) and `localStep('db_backup')`. Sketch (bash 3.2
compatible: no associative arrays, because macOS ships bash 3.2):

```bash
OWN_PATH='deploy/gwp/deploy-uat.sh'
OWN_SHA256='<64 hex>'
OWN_ARGS=('--env' 'uat')
ROLLBACK_SERVICES=('app' 'video-worker')      # app.service + ownScript.services
...
OWN="${AOM_DEPLOY_OWN_SCRIPT:-}"
[ -n "$OWN" ] && [ -f "$OWN" ] || die "this environment runs your own deploy script; Guildwise on this computer needs an update"
own_sha() { { sha256sum -- "$1" 2>/dev/null || shasum -a 256 -- "$1"; } | cut -d' ' -f1; }
[ "$(own_sha "$OWN")" = "$OWN_SHA256" ] || die "script changed since approval, approve again ($OWN_PATH)"
# ... commit/checkout checks, lock, tools, compose file, every ROLLBACK_SERVICES name exists, WORK, check_origin ...
keep_ref() { local s; s="$(printf '%s' "$1" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.-' '-')"; printf 'guildwise-rollback/%s:%s-%s' "$IMAGE" "$s" "$ENV_NAME"; }
PREV_IDS=()
for s in "${ROLLBACK_SERVICES[@]}"; do
  id="$(dc ps -q "$s" 2>/dev/null | head -n 1)" || id=
  img=""; [ -z "$id" ] || img="$(docker inspect --format '{{.Image}}' "$id" 2>/dev/null)" || img=""
  PREV_IDS+=("$img")
  [ "$DRY_RUN" = 1 ] || [ -z "$img" ] || docker tag "$img" "$(keep_ref "$s")"   # protects it from pruning, names it for rollback.yml
done
# on_exit: for each service i whose current image id differs from PREV_IDS[i] (and PREV_IDS[i] is not empty), add
#   "  <svc>:\n    image: \"<keep_ref svc>\"" to $WORK/rollback.yml; then
#   dc -f "$WORK/rollback.yml" up -d --no-build --no-deps <those services>; wait_healthy 60
#   (same messages as localGuard: "putting the previous version back", "ROLLBACK FAILED ... by hand",
#    "the database was NOT rolled back; the backup ... is $BACKUP_FILE"); empty PREV: "there is no previous version".
# trap on_exit EXIT; trap 'exit 143' TERM; trap 'exit 130' INT
if [ "$DRY_RUN" = 1 ]; then
  would "run your own script $OWN_PATH (sha256 ${OWN_SHA256:0:12}) with: ${OWN_ARGS[*]:-no arguments}"
  would "check $HEALTH_URL answers, and put the previous version of ${ROLLBACK_SERVICES[*]} back if it does not"
  say "dry run finished: your script was not run, nothing was changed"; exit 0
fi
# step: db_backup (when configured), exactly as localStep
SWITCHED=1
set +e
"$OWN" "${OWN_ARGS[@]}" 9>&- </dev/null      # the deploy lock (fd 9) is not inherited
rc=$?
set -e
[ "$rc" -eq 0 ] || die "your script $OWN_PATH exited with $rc (the previous version is put back when it can be)"
wait_healthy "$HEALTH_TIMEOUT" || die "the site did not become healthy within ${HEALTH_TIMEOUT}s (the previous version is put back when it can be)"
FINISHED=1
done_line   # version = SHORT (the runner keeps the last AOM-DEPLOY line, so this one wins over the script's own)
```

Notes for the builder:
- `"${OWN_ARGS[@]}"` with an empty array fails under `set -u` in bash < 4.4. Use `${OWN_ARGS[@]+"${OWN_ARGS[@]}"}`.
- The rollback compares image **ids** (`docker inspect --format '{{.Image}}'` of the current container), not tags. That
  covers a script that rebuilds `:latest` in place. A script that already rolled back by itself leaves the id unchanged,
  so nothing is done twice.
- The runner kills the process group on a timeout (`signalGroup`), so the own script also gets TERM, and the wrapper's
  `exit 143` runs `on_exit` (same as today, `killGraceSec` 180 s for an http health check).
- Only the listed services are put back. Other changes the script makes (files, volumes, migrations) are not undone,
  and neither is the database, as today. The UI and the docs say so.

### Runner (apps/runner)

New `apps/runner/src/delivery/own-script.ts`:
- `readOwnScript(dir, vault, path, opts)` → `{ content: Buffer, sha256, executable }` or throws
  `OwnScriptError('missing'|'unsafe'|'too_big'|'unreadable')`. Checks: `ownScriptPathProblem(path, vault.folder)`.
  **git:** `git ls-tree -z HEAD -- <path>` with `hardenedGitArgs`. The entry must be a blob with mode 100644/100755,
  not 120000 (symlink) or a submodule. Then `git cat-file blob <oid>`. **local:** walk the segments with `lstat` and
  refuse a symlink anywhere on the path (as `refuseSymlinks`), require `isFile()`, then `readFileSync`. Size cap 256 KB.
  NUL bytes in the first 4 KB count as `unsafe` (binary).
- `listVaultScripts(dir, vault)` for `deploy.scripts`. git: `git ls-tree -r -z HEAD`; local: a directory walk (skip
  symlinks). Keep files that end in `.sh`/`.bash` or have the executable bit. Skip hidden segments and
  `<folder>/delivery/**`. At most 300 entries, each with size, sha256, `shebang` (the first bytes are `#!`) and
  `findSecret` of the text.

`DeliveryService` (`apps/runner/src/delivery/service.ts`):
- `scripts(p)` handles `deploy.scripts`. It syncs a git vault first (best effort; on failure it lists from the clone's
  HEAD), returns the listing and, when `p.path` is given, that file with its content. It never throws.
- `inspect()`: after `inspectBundle`, for each recipe env with `ownScript`, it reads the file at the **same commit** it
  inspected and adds `lintRecipe` items through `LintInput.ownScripts` (`own_script_missing`, `own_script_changed`,
  `own_script_no_shebang`, `secret_in_file`). These stop an approval (`lintHasErrors`) and show on the page.
- `write()`: when the written `recipe.yaml` pins an own script, it reads the file at HEAD before saving. If the hash
  differs, it refuses: `deploy/gwp/deploy-uat.sh changed since you picked it: pick it again`. Nothing is written.

`DeployExecutor` (`apps/runner/src/delivery/exec.ts`), in `execute()` right after the `target_not_in_recipe` check and
**before** secrets, the checkout and `started.json`:

```ts
let own: { file: string; sha256: string } | undefined;
if (env.ownScript) {
  if (p.vault.storage === 'git') await this.deps.vaults.syncNow(p.vault.vaultId).catch(() => undefined); // best effort
  let got: { content: Buffer; sha256: string };
  try {
    got = await this.deps.vaults.exclusive(p.vault.vaultId, (dir) => readOwnScript(dir, p.vault, env.ownScript.path));
  } catch (err) {
    if (err instanceof OwnScriptError && err.code === 'missing') return refused(`script_missing:${env.ownScript.path}`, { hash: bundle.hash });
    return refused(`script_unreadable:${env.ownScript.path}`, { hash: bundle.hash });
  }
  if (got.sha256 !== env.ownScript.sha256)
    return refused(`script_changed:${env.ownScript.path}`, {
      hash: bundle.hash,
      summary: `refused: script changed since approval, approve again (${env.ownScript.path})`,
    });
  const dirOwn = join(work, 'own-script'); mkdirSync(dirOwn, { recursive: true, mode: 0o700 });
  const file = join(dirOwn, basename(env.ownScript.path));
  writeFileSync(file, got.content, { mode: 0o700 }); chmodSync(file, 0o700);  // the bytes that were hashed, nothing re-read
  own = { file, sha256: got.sha256 };
}
```

- `scriptEnv(...)` adds `AOM_DEPLOY_OWN_SCRIPT` and `AOM_DEPLOY_OWN_SCRIPT_SHA256` when `own` is set, before
  `...secrets`. A secret named like an `AOM_DEPLOY_*` variable keeps today's order. Put the two new keys after
  `...secrets`, so that no secret can redirect the script path.
- `snapshot(p)` (local approval detail) adds the own script as a pseudo-file `vault:<path>` with its current content.
  `hash` stays the bundle hash, so `ApprovedBundles` and the diff work unchanged. `describeBundle`
  (`apps/runner/src/policy/deploy-detail.ts`) prints `own script  <path>  sha256 <pinned>` under "what runs" and a
  WARNING line when the current sha differs. It lists the env names from `OWN_SCRIPT_ENV_NAMES`.
- Announce `DEPLOY_OWN_SCRIPT_CAPABILITY` in the hello capabilities (`runner.ts:2632`), and dispatch `deploy.scripts`
  next to `recipe.inspect` (`runner.ts:5164`). It is a read-only command, ungated like `recipe.inspect`.

**No change** in `deploy-pin.ts` (`deployPinHashes`) or `gate.ts`. A new pinned script means a new recipe hash, which the
local gate already holds for a local yes. The same applies to `vaults/write.ts` (see finding 3) and to `move.ts`
(`DeployMover` moves an app to another server; own scripts are local-only). The brief names these files; explain the
choice in the PR description so the reviewer sees it was deliberate.

### Server (apps/server)

`apps/server/src/delivery/setup.ts`:
- `previewSetup`: for each env with `ownScript`, it adds lint `own_script_path` from
  `ownScriptPathProblem(path, vault.folder)` and `runner_update_needed` when the vault workstation (and the target's
  workstation, if different) lacks `deploy-own-script:1` (as for `needsV2`). It adds
  `ownScripts: ownScriptPreview(env, env.secrets)` to the DTO. `differsFromCurrent` and `currentGeneratedHash` need no
  change: the wrapper and the recipe include the path and sha, so a new sha means a new hash.
- `publishSetup`: blocks on a missing capability like `v2BlockedReason`. Commit message:
  `delivery setup for <KEY> (guided, own script <path>)` when any env has one.
- `requestSetupDryRun`: treat an `ownScript` env as hand-written (Owner only), even though the wrapper never runs the
  script in a dry run. This keeps the rule simple and conservative.
- New: `requestVaultScripts(ctx, user, projectId, path?)` (project owner) enqueues `deploy.scripts` to the vault's
  workstation (TTL 5 min) and returns `{ commandId }`. `vaultScriptsResult(commandId)` reads `runner_commands.result`.
  Validate `path` with `VaultScriptPathSchema` and `ownScriptPathProblem` before enqueueing.
- Routes (`apps/server/src/routes/delivery.ts`): `POST /api/projects/:id/delivery/setup/vault-scripts` (body
  `{ path? }`) and `GET /api/projects/:id/delivery/setup/vault-scripts/:commandId`.
- Gateway (`runner-gateway/handlers.ts`): `deploy.scripts` results are stored on `runner_commands.result` like
  `runner.diagnostics`. Strip `content` larger than 256 KB defensively.

`apps/server/src/delivery/runs.ts` (`applyDeployResult`): the summary for `script_changed:` / `script_missing:` uses
`refusalText` (`refused: script changed since approval, approve again (deploy/gwp/deploy-uat.sh)`). Raise a Desk
notice as for `missing_secret` (`subkind 'deploy_script_changed'`,
`subjectKey deploy_script:<project>:<env>:<path>`, title `<KEY>: <env> deploy script changed since approval`, body:
"Nothing ran. Open Environments, review the new version of <path> and approve it again."). An `after_merge` test site
otherwise fails silently on every merge.

`apps/server/src/delivery/environments.ts` (`buildStatus`): before the `failed` branch, if the last run is `refused`
with `script_changed:`/`script_missing:` and no newer approval exists, set `state = 'changed'` and
`text = 'Your deploy script <path> changed since it was approved. Nothing ran. Review it and approve it again.'`. The
same applies when the stored recipe lint has `own_script_changed`/`own_script_missing` for that env. Add
`ownScript: { path, sha256, problem: 'changed' | 'missing' | null } | null` to `EnvironmentStatusDto`
(`packages/shared/src/delivery/environments.ts`, optional for older clients).

Optional (cheap, recommended): `DeliveryRecipeApproved` payload gets
`ownScripts: [{ env, path, sha256 }]` from the parsed recipe, for the audit trail ("the approval records the
script's hash").

### Web (apps/web)

- `components/environments/EnvDetails.tsx` (`DockerDetails`): a new fieldset **"How does each update run?"**
  (`data-testid="update-how"`), shown only for `this_computer` + Docker:
  - **Guildwise's steps** (`update-generated`, default): today's form, including N14a's Build settings.
  - **Use my own deploy script** (`update-own-script`): hides N14a's Build settings and the restart step, and shows
    `OwnScriptPicker`. The database backup choice stays.
- New `components/environments/OwnScriptPicker.tsx` (`own-script-picker`):
  - It lists the vault scripts (`own-script-row`, with the path, the size and the first 12 hex characters of the hash).
    It marks one without a `#!` first line, or one the secret scan flags, as not selectable, with the reason.
  - Selecting a script loads its content read-only (`own-script-content`, collapsed by default) and shows the full
    sha256 (`own-script-sha`).
  - Arguments go in one text input split on spaces (`own-script-args`), each checked against the shared charset.
  - **"Services your script updates (put back if the update fails)"** shows checkboxes from the chosen stack's
    services (`own-script-services`). The primary service is always on.
  - The empty state reads: "No scripts in the project vault yet. Add one to the vault (for example
    deploy/<key>/deploy-uat.sh), then press Check again."
  - When the setup already pins a path and the listing shows another sha, it shows **"Changed since approval"**
    (`own-script-changed`) with both hashes and the button **Use this version** (`own-script-use-new`).
- `answers.ts`: `Answers.updateBy: 'generated' | 'own'` and `Answers.ownScript`. `buildEnv` sets `env.ownScript` and
  steps `[db_backup?]` for `own`. For `generated` it drops `ownScript` and returns today's steps, which is the switch
  back. `answersFromEnv` maps both ways.
- `EnvReview.tsx`: an **"Your own script"** block (`own-script-preview`) from `preview.ownScripts`: the vault path, the
  sha256, the exact command, the working directory and the environment variable names, with secrets as `NAME=****`. It
  sits next to N14a's build-command preview.
- `model.ts`: `howItStarts` returns "Updates with your own script <path>." In `cardInfoLocal` / `withServerState`, when
  `status.ownScript?.problem` is set: chip **Script changed** (amber), the server's sentence, and the action `review`.
  That action opens `EnvironmentDialog` on that environment at the details step with the picker open. Approving the
  changed recipe is not offered there, because it would still pin the old hash.
- `api/queries/deploy-setup.ts`: `useVaultScripts(projectId)` starts the listing (POST) and polls the GET by
  `commandId` every 1.5 s until there is a result (or 60 s). `useVaultScript(projectId, path)` returns one file with its
  content.

### Docs

`docs/USER-GUIDE.md` §4.27 (line 1628) gets a paragraph **"Using your own deploy script"**:
- When to use it and how to pick a vault script.
- What "approved by hash" means, and what happens on a change: the deploy is refused before anything runs with "script
  changed since approval, approve again"; the card shows **Script changed**; press Review, **Use this version**, Save,
  Try, Approve.
- The full list of environment variables (from `OWN_SCRIPT_ENV_NAMES`), the working directory (the checkout) and the
  exit-code contract (0 = done; anything else, or no healthy site within the health timeout, puts back the previous
  image of the listed services; the database is never rolled back).
- That a try never runs your script, and that the app must run from the compose file and project named in the setup.
- The Guildwise-Cloud example.

Also mention `ownScript` in `docs/design/ceo-front-door.md` §9 if the recipe fields are listed there.

## Risks and traps

1. **Running uncommitted or symlinked content.** Read git vaults through `ls-tree`/`cat-file` at HEAD only, and refuse
   symlinks and submodules. Local vaults: lstat every segment. Run the bytes that were hashed, never re-open the vault
   file.
2. **The check must come before anything runs.** Put it before `secretsFor`, `prepareCheckout` and `started.json`.
   Test that no checkout folder and no marker exist after a refusal.
3. **Stale clone.** Without the sync, a vault edit pushed from elsewhere would not be seen, and the old (approved)
   version would run. That is safe, but the UAT step for AC3 would fail. Sync first, best effort. If the sync fails,
   the log says "could not refresh the vault: using the last copy".
4. **The app started from other compose files.** The rollback uses the setup's compose file and project, like today.
   `check_origin` runs before the script, so a stack started from several files is refused up front (same limitation
   and message as the generated script). The Guildwise-Cloud UAT must run from one compose file with the project named
   in the setup. Check this in the UAT dry run.
5. **Old runners.** The wrapper refuses without `AOM_DEPLOY_OWN_SCRIPT`, and the server blocks publishing without the
   capability. Both are needed: the deploying workstation can differ from the vault workstation.
6. **bash 3.2.** No associative arrays, and use `${arr[@]+"${arr[@]}"}` for empty arrays under `set -u`.
7. **Secrets.** Use the same `scriptEnv`/`redactSecrets` path. Never `set -x` in the wrapper, and never echo the
   environment. The preview only ever has names.
8. **Group order.** Build after GWP-95 lands. Reuse its DockerDetails section and LintItem codes, and do not fork
   `localScript`. The wrapper is its own function.
9. **GWP-89** shares `deploy-pin.ts`/`gate.ts`. This design changes neither.

## Acceptance criteria mapped to the design

| Criterion | Where it is met |
|---|---|
| Pick **Use my own deploy script**, choose a vault script, approve; the approval records the hash | `DockerDetails` choice + `OwnScriptPicker` (`deploy.scripts` listing); `setup.ownScript.sha256` → `recipe.yaml ownScript` → bundle hash the Owner approves (plus `DeliveryRecipeApproved.ownScripts`) |
| A Guildwise-Cloud test site with `deploy/gwp/deploy-uat.sh` deploys on a merge | Wrapper runs the verified copy in the checkout with the deploy env (signed-target vars included); `after_merge` trigger unchanged |
| Script changed after approval → next deploy refused before anything runs, says re-approval needed; after re-approval it deploys | Runner check in `execute()` before secrets, checkout and marker (`script_changed:<path>` → "script changed since approval, approve again"); inspect lint, env card **Script changed** + Desk notice; re-pick → publish → try → approve |
| Dry run shows path, hash, exact command, env names; no secret in clear text in preview, log or record | `SetupPreviewDto.ownScripts` (`ownScriptPreview`), wrapper dry-run `would:` lines, runner `describeBundle`; values only on the runner, redacted by `redactSecrets` and `maskText` |
| Non-zero exit or failed health check rolls back | Wrapper `on_exit`: previous image ids per listed service through `rollback.yml`, same messages as the generated script |
| Switching back works; untouched setups unchanged | `buildEnv` for `generated` drops `ownScript` and restores the steps; golden test: no `ownScript` → byte-identical files and hash |
| USER-GUIDE 4.27 documents it | Docs section above |

## Tests (for the builder; E2E is the tester's)

- **shared** `packages/shared/test/recipe-schema.test.ts`: `ownScript` parses. The path is refused for `/abs`, `../x`,
  `a/../b`, `.git/x`, `.claude/x`, `projects/gwp/delivery/scripts/x.sh` (through `ownScriptPathProblem`), and a bad sha
  is refused. `lintRecipe` gives `own_script_missing` (no file), `own_script_changed`, `own_script_no_shebang` and
  `secret_in_file`.
- **shared** `setup-compile.test.ts`: (1) **golden first**: the existing fixtures compile byte-identical with no
  `ownScript`; (2) the wrapper fixture (`fixtures/setup/own-script/local.sh`) has the lock name, the sha check, the
  `9>&-`, rollback over two services, dry run not calling the script, and `bash -n` passes; (3) `validateEnvShape`
  refuses ssh, direct, `compose_up_local` and build settings when `ownScript` is set; (4) the recipe carries
  `ownScript {path, sha256}`.
- **runner** `deploy-exec.test.ts` (with a temp git vault and a local vault):
  - The hash matches, so the script runs (a stub prints its env names and `pwd` = checkout).
  - The hash differs, so the run is refused `script_changed:…`: there is no `started.json` and no checkout, and the stub
    never ran (a sentinel file).
  - A missing file gives `script_missing`, and a symlink gives a refusal.
  - An uncommitted working-tree edit in a git vault is ignored.
  - A secret value printed by the script is redacted in `logTail`.
  - A stub that exits 3 → `failed`, and the wrapper's rollback lines appear. Use a fake `docker` on PATH, as
    `generated-scripts.test.ts` does.
  - A health failure triggers a rollback.
- **runner** `generated-scripts.test.ts`: the wrapper with a fake docker: the previous id is tagged, the switch happens,
  a failure re-ups only changed services, and a dry run never runs the own script.
- **runner** `setup.test.ts` / `devops-setup.test.ts`: `recipe.write` is refused when the vault file no longer has the
  picked hash, and `inspect` emits `own_script_changed`. `deploy-approval-detail.test.ts`: `describeBundle` shows the own
  script line, its env names and its diff.
- **server** `delivery-setup.test.ts`: the preview has `ownScripts` with masked secrets. The capability lint and publish
  block work. `vault-scripts` enqueue and result work. A `script_changed` refusal → env `changed` state, the
  `ownScript.problem` field and a Desk notice. Run these against the test Postgres only if the sandbox allows it, and
  name them in the handoff otherwise.
- **web**: `answers.ts` round trip (generated ↔ own), the `model.ts` Script-changed card, and an `OwnScriptPicker`
  render test.

## Assumptions about unlanded dependencies (GWP-95, N14a)

The GWP-95 design summary is the only source; its report is not in the working branch.

1. N14a adds optional `SetupApp.build {args, target}` and `SetupApp.alsoRebuild[]` and does **not** bump
   `SETUP_GENERATOR`. *If wrong:* only the validation rule "no build settings with an own script" and the field names
   in `buildEnv` change.
2. N14a puts a **Build settings** section inside `DockerDetails` and a masked build-command preview (shared
   `buildCommandLines`) into the setup preview / `EnvReview`. *If wrong:* the "How does each update run?" choice and
   the own-script preview move next to wherever those live.
3. N14a keeps `env.secrets` as the one list of secret names the runner resolves and redacts (its `recipeEnv` adds the
   build-arg vault references to it). *If wrong:* the own-script env must merge N14a's list into what `scriptEnv`
   receives, or the preview's masked names.
4. N14a extends `LintItem.code` (`unknown_service`, `secret_not_set`). This card adds `own_script_*` to the same union.
   *If wrong:* merge the unions by hand. No behaviour depends on the order.
5. N14a changes `localScript` only when its new fields exist and keeps the helpers (`localGuard`, `originCheck`,
   `lockBlock`, `localStep`) reusable. *If wrong:* the wrapper reuses whatever lock, origin and backup helpers exist
   after N14a. Its own rollback block does not depend on N14a's multi-service rollback.

## Follow-ups (not in this card)

- Own scripts for ssh and direct environments (needs a remote rollback design).
- A web diff of the old and new script version on re-approval. Today the diff exists only in the local approval detail
  (`ApprovedBundles`).
