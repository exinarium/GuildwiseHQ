# Test site from the Environments page: copy the signed runner release into the build, and safe build-argument names

## The question

Two follow-ups from the build-arguments work (GWP-95), both in the guided delivery code:

- **A.** A target that requires signed runners (R30) gets a verified runner release folder (`AOM_DEPLOY_RUNNER_RELEASE_DIR`),
  but no guided step puts it into the checkout. Guildwise-Cloud's own-key build needs `runner-release/` in the build
  context, and a `custom_command` step cannot expand `$AOM_DEPLOY_RUNNER_RELEASE_DIR` (argv, no shell). So the
  Guildwise-Cloud test site still cannot build from the Environments page.
- **B.** The server script ("build here and copy", `build_image_local` with build settings) exports every build argument
  under its own name in a subshell before `docker build -t "$TAG" ... "$CHECKOUT"`. An argument named `TAG`, `CHECKOUT`,
  `PATH` or `DOCKER_HOST` changes the tag, the context, the programs found or the Docker engine.

Guildwise-Cloud needs no change: it is the site used for acceptance.

## Findings

### Where things are today

| Concern | Code |
| --- | --- |
| Step model, per-hosting step lists, shape rules | `packages/shared/src/delivery/setup.ts`: `DeployStepSchema` (l.271), `ALLOWED` (l.431), `DIRECT_KINDS` (l.450), `validateEnvShape` (l.548), `validateBuildShape` (l.652), `describeSetupStep` (l.733) |
| Script generation | `packages/shared/src/delivery/setup-compile.ts`: `localStep` (l.566), `sshStep` (l.1073), `overrideWriter` + `baVar` = `AOM_BA_n_m` (l.220, l.316), `sshBuildCustom` (l.1280), `buildCommandLines` (l.262), `compileSetup` (l.1548) |
| Steps the Environments page makes | `apps/web/src/components/environments/answers.ts` `buildEnv` / `answersFromEnv` (steps come from `setup-templates.ts` plus the answers; there is no free step editor), `BuildSettings.tsx`, `EnvDetails.tsx` `DockerDetails` |
| Preview and save | `apps/server/src/delivery/setup.ts` `previewSetup` (compile issues → `ok:false`; lint errors refuse `publishSetup`), `buildSettingsLint`, `targetsOf`, `targetSigning` (`signing-gate.ts`) |
| Signed release folder | `apps/runner/src/runner.ts:1416` `signedReleaseDir` = `dirname(artefact.path)` (the folder holding `manifest.json`, `manifest.json.minisig` and `aom-runner-<v>.tgz`); `exec.ts:494` puts it in `AOM_DEPLOY_RUNNER_RELEASE_DIR` when `p.signing` is set |
| Deploy checkout | `apps/runner/src/delivery/checkout.ts`: a fresh `git worktree add --detach` per run under the run's work folder, removed with `--force` afterwards |

### Facts that shape the design

1. **Both supported build paths build on the workstation.** This computer: `compose_up_local` / `compose_run` build with
   context `"$CHECKOUT"`. Server "build here and copy" and "registry": `build_image_local` runs `docker build ...
   "$CHECKOUT"` on the workstation. So the release folder, a local folder of the runner, is reachable from the script
   on both paths. This answers the planner's open point (2): nothing has to travel over ssh. Only "build on the server"
   (`ship_source_ssh` + `build_image_server`) builds elsewhere, and it ships `git archive "$COMMIT"`, so an untracked
   copied folder would never arrive. The step is refused there (build settings are already refused there for the same
   reason).
2. **The runner already gates the folder.** `checkDeploySignature` (`runner.ts:5008`) refuses a signed deploy unless the
   artefact was prepared for this target on this workstation, lies inside `release-prep/`, matches the signed sha256 and
   verifies with the target key. Only then does the script run with `AOM_DEPLOY_RUNNER_RELEASE_DIR` set. **No runner
   change is needed**: the generated script only has to read the variable, check it and copy.
3. **Dry runs carry no signing.** `runs.ts:941` computes `signing` only when `!runDry`. So in a dry run (also the one
   that approval needs) `AOM_DEPLOY_RUNNER_RELEASE_DIR` is absent. The step must not fail a dry run for that. It says
   what it would do instead.
4. **The checkout is fresh and thrown away**, so writing into it is safe. Guildwise-Cloud ignores `runner-release/` in
   `.gitignore`, so a fresh checkout does not have it. Its `.dockerignore` does not exclude it. Its `runner-release.sh
   own-key` reads `runner-release/{manifest.json, manifest.json.minisig, aom-runner-<v>.tgz}` at the repository root.
5. **A repository can contain a symlink.** A checkout could have `runner-release -> /somewhere` (or a parent folder
   symlink). A plain `cp -R` would then write outside the checkout. The step must refuse an existing destination and a
   symlinked parent.
6. **`docker build --build-arg NAME` takes the value from the docker client's environment under that same name.** Any
   way of keeping `docker build` puts `NAME=value` into the docker CLI's environment. For `NAME=DOCKER_HOST` (or
   `DOCKER_CONTEXT`, `DOCKER_CONFIG`, ...) that redirects the client, whatever the script's own variables are called.
   Positional `TAG`/`CHECKOUT` fixes the tag and context but not `PATH` or `DOCKER_HOST`. **Only the compose route the
   local path already uses** (an override with `args: {NAME: "${AOM_BA_1_j}"}` and an exported `AOM_BA_1_j`) keeps every
   argument out of every process environment under its own name.
7. **The local path is already safe.** `overrideWriter` exports only `AOM_BA_n_m`, and compose fills the args from them.
8. **A secret named by a build argument is exported by the runner under the secret's name** (`exec.ts` `...secrets`).
   A build argument `{name: X, secret: DOCKER_HOST}` would therefore also redirect docker. The reserved-name check must
   cover the secret name a build argument uses, not only the argument name.
9. **Where the check lives matters for stored setups.** Anything in `validateEnvShape` runs inside the schema's
   `superRefine`. A stored setup that breaks a new schema rule stops parsing (`getSetupState`, `currentGeneratedHash`
   and the page lose it). The reserved-name check therefore goes in `compileSetup`'s post-parse issues: a stored setup
   still loads and shows the message, and preview, save and dry run are refused until the argument is renamed. The new
   step kind has no stored instances, so its rules can be schema shape rules.
10. **The target's signing setting is known only to the server** (`deploy_targets.signing.required`). The shared compiler
    has no targets. So "only for a target that requires signed runners" is a server lint error at preview/save (plus a
    runtime check in the script), and a disabled control with a reason in the web form.

## Options compared

### A. Where the copy runs

| Option | Works for local and ssh build-here | Needs runner change / capability gate | Visible in the approved script | Verdict |
| --- | --- | --- | --- | --- |
| A1. The runner copies before the script starts (new recipe field) | Yes | Yes (protocol field, capability gate, old runners ignore it) | No | No |
| A2. `custom_command` with `$AOM_DEPLOY_RUNNER_RELEASE_DIR` | — | Would need shell expansion in argv (forbidden) | — | No |
| **A3. A typed guided step compiled into the script; the script reads `AOM_DEPLOY_RUNNER_RELEASE_DIR` itself** | Yes (both build on the workstation) | No | Yes, hashed and approved like every step | **Chosen** |

### B. How build arguments reach the server-path build

| Option | `TAG`/`CHECKOUT` safe | `PATH` safe | `DOCKER_HOST` safe | Matches local path | Verdict |
| --- | --- | --- | --- | --- | --- |
| B1. Positional `TAG`/`CHECKOUT` to a function, keep exports | Yes | No | No | No (third convention) | No |
| B2. `env NAME="$AOM_BA_1_j" docker build --build-arg NAME` | Yes | Only with an absolute docker path | No (fact 6) | Half | No |
| B3. `--build-arg NAME=value` on argv | Yes | Yes | Yes | No | No: secret values in `ps` |
| **B4. The local path's override: `write_build_override` + `docker compose -f <override> build "$SERVICE"` on the workstation** | Yes | Yes | Yes | **Same code (`overrideWriter`, `AOM_BA_1_j`)** | **Chosen** |

B4's cost is that the server path with build settings now needs `docker compose` v2 on the workstation. The legacy path
without build settings keeps plain `docker build`. The script checks for compose and says so plainly.

## Recommendation and design

### 1. Data model (`packages/shared/src/delivery/setup.ts`)

New step, added to the `DeployStepSchema` union next to `custom_command`:

```ts
/** A folder inside the checkout: relative, no '.' or '..' segment, not inside .git. */
export const CheckoutSubdirSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/, 'a folder inside the approved version, like runner-release/ (no leading /)')
  .refine((p) => !p.replace(/\/$/, '').split('/').some((s) => s === '.' || s === '..'), "the folder must stay inside the approved version (no '.' or '..')")
  .refine((p) => p.split('/')[0] !== '.git', 'the folder cannot be inside .git');

/** R30: copy the signed runner release that was checked for this place into the checkout, before the build. */
z.object({
  kind: z.literal('copy_runner_release'),
  /** Relative to the checkout. */
  dest: CheckoutSubdirSchema.default('runner-release/'),
}),
```

- `ALLOWED.this_computer` and `ALLOWED.ssh` gain `'copy_runner_release'`. It is **not** in `DIRECT_KINDS` (the existing
  "belongs to apps that run in Docker" message covers it), and `validateOwnScriptShape` already refuses every step but
  `db_backup` (the own script gets `AOM_DEPLOY_RUNNER_RELEASE_DIR` itself).
- "Appears twice" is covered by the existing `once()` loop (it is not `custom_command`).
- `validateEnvShape` adds, when the step is present (all plain words):
  - this computer: it must come before `compose_up_local` and before every `compose_run` (both build from the
    checkout): "The signed runner release must be copied before the app is built."
  - ssh, method `build_on_server`: "The signed runner release is copied into the build on this computer. A server that
    builds the app itself never gets it: choose Build here and copy it."
  - ssh without `build_image_local` (registry pull only): "Copying the signed runner release needs the step that builds
    the image on this computer."
  - ssh: it must come before `build_image_local` (same message as for this computer).
- `describeSetupStep`: `Copy the signed runner release that was checked for this place into ${dest} of the approved
  version, before it is built. If no signed release was prepared for this deploy, the update stops before anything is
  built.`
- A helper `releaseDestOf(s) = s.dest.replace(/\/$/, '')` is used by the compiler, so `runner-release/` and
  `runner-release` behave the same.

### 2. Reserved names: one shared list (`packages/shared/src/delivery/script-names.ts`, exported from the index)

```ts
/** Why a build argument (or the secret it reads) cannot have this name, or null. Case-sensitive, as the shell is. */
export function reservedBuildArgReason(name: string): string | null;
export const RESERVED_SCRIPT_NAMES: readonly string[];   // exact names
export const RESERVED_NAME_PREFIXES: readonly string[];  // ['AOM_DEPLOY_', 'AOM_BA_', 'DOCKER_', 'COMPOSE_', 'BASH_', 'LD_']
```

Contents, each with a reason category so the message says why:

- **The scripts' own variables** ("the deploy script uses NAME for its own value"): every UPPER-CASE variable that any
  generated script (local, ssh, own-script wrapper, direct) sets or reads: `DRY_RUN COMMIT CHECKOUT SHORT TAG IMAGE
  SERVICE PREVIOUS ENV_NAME KEEP_IMAGES HEALTH_URL HEALTH_TIMEOUT LOCK_DIR LOCK_PROJECT WORK OVERRIDE BACK SWITCHED
  FINISHED BACKUP_FILE BACKUP_DIR DB_SERVICE DB_USER DB_NAME DB_ENGINE DB_FILE KEEP_BACKUPS RUN_SERVICE HOST SSH_CMD
  SSH_OPTS REMOTE_PRE IMAGE_VAR REGISTRY SRC_DIR SRC_DEST APP_DIR STATE VAR VAL CURRENT_IMAGE RUNNING_IMAGE
  OVERRIDE_BEFORE ENGINE_VERSION OWN OWN_PATH OWN_SHA256 OWN_ARGS ROLLBACK_SERVICES PREV_IDS MANAGER UNIT UNIT_LABEL
  SCOPE USE_SUDO PM2_NAME CURRENT_LINK KEEP_RELEASES ADOPT ADOPT_STARTED ADOPT_DONE RELEASE PREVIOUS_TARGET
  RUNNING_RELEASE LINK_KIND FLIPPED RESTART_FAILED ROLLBACK_ON QUIET S`, the new step's own variables
  (`RELEASE_FROM RELEASE_TO`), and the numbered ones by pattern `^(SERVICE|IMAGE|TAG|PREVIOUS)_[0-9]+$`.
- **What the shell and its programs read** ("the shell and the programs the script starts read NAME"): `PATH HOME IFS
  TMPDIR XDG_RUNTIME_DIR SECONDS LC_ALL BASH_ENV ENV CDPATH SHELLOPTS BASHOPTS PS4 SSH_AUTH_SOCK`, prefixes `BASH_`, `LD_`.
- **Docker and Compose settings** ("NAME tells Docker or Compose which engine, project or files to use"): prefixes
  `DOCKER_` (`DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, ...) and `COMPOSE_` (covers the scripts' `COMPOSE_FILE`,
  `COMPOSE_PROJECT`, `COMPOSE_VERSION` as well).
- **What the deploying computer hands to the script** ("names starting with AOM_DEPLOY_ come from the computer that
  deploys"): prefix `AOM_DEPLOY_`; and `AOM_BA_` ("the script carries build arguments in AOM_BA_ names").

Deliberately **not** reserved: `RUNNER_RELEASE`, `AOM_RUNNER_RELEASE_PUBKEY` (Guildwise-Cloud's own build arguments; the
script never reads them), `BUILDKIT_*` and the proxy names `HTTP_PROXY` etc. (Docker's predefined build arguments, which
people do pass), and lower-case names (the scripts' lower-case variables are function locals and are never exported;
after B no argument is ever a shell variable). The private names make a clash harmless at run time. The list is the
second layer the card asks for, kept narrow so valid setups keep working.

**Where it is checked:**

- `compileSetup` post-parse issues (fact 9), for every guided Docker environment, for each build argument of
  `app.build` and `alsoRebuild[].build`, on the argument name and on the secret name it uses:
  - `${env}: the build argument TAG of "app" cannot be used: the deploy script uses TAG for its own value. Rename the argument.`
  - `${env}: the build argument PUBKEY of "app" reads the secret DOCKER_HOST, which cannot be used: DOCKER_HOST tells Docker which engine to use. Rename the secret.`
  - Messages name the argument and the reason only, never a value.
  Since `previewSetup` and `publishSetup` both start with `compileSetup`, this is also the save-time check on the server.
- Web `BuildEditor`: the name field (and the secret-name field) shows `reservedBuildArgReason(...)` as its error, so the
  person sees it while typing. The server stays the authority.
- The runner uses the same list in its script tests (section 6).

### 3. Generated scripts (`setup-compile.ts`)

**3a. New step, the same lines for `localStep` and `sshStep`** (both run on the workstation). One function
`copyRunnerReleaseLines(s, i)`; every compile-time value goes through `shq`; the path is split at compile time so each
parent can be checked:

```bash
# step 1: copy the signed runner release into the build context (runner-release/)
RELEASE_TO='runner-release'
if [ "$DRY_RUN" = 1 ]; then
  would "copy the signed runner release into $RELEASE_TO/ of the approved version (the release is prepared and checked when the deploy runs)"
else
  RELEASE_FROM="${AOM_DEPLOY_RUNNER_RELEASE_DIR:-}"
  [ -n "$RELEASE_FROM" ] || die "step 1: no signed runner release was prepared for this deploy (the place must take only signed runners, and the release must be packaged and signed for it); nothing was built"
  case "$RELEASE_FROM" in /*) ;; *) die "step 1: the signed runner release folder is not a full path; nothing was built" ;; esac
  [ -d "$RELEASE_FROM" ] && [ ! -L "$RELEASE_FROM" ] || die "step 1: the signed runner release folder is missing; nothing was built"
  [ -f "$RELEASE_FROM/manifest.json" ] && [ -f "$RELEASE_FROM/manifest.json.minisig" ] || die "step 1: the signed runner release is incomplete (manifest.json and its signature); nothing was built"
  [ -d "$CHECKOUT" ] || die "AOM_DEPLOY_CHECKOUT is not a folder"
  case "$CHECKOUT" in /*) ;; *) die "AOM_DEPLOY_CHECKOUT must be a full path" ;; esac
  # (one line per parent folder of a nested destination, e.g. for build/runner-release:)
  # [ ! -L "$CHECKOUT/build" ] && { [ ! -e "$CHECKOUT/build" ] || [ -d "$CHECKOUT/build" ]; } || die "step 1: build in the approved version is not a plain folder; nothing was built"
  [ ! -e "$CHECKOUT/$RELEASE_TO" ] && [ ! -L "$CHECKOUT/$RELEASE_TO" ] || die "step 1: $RELEASE_TO already exists in the approved version: the signed release is never mixed with files from the repository; nothing was built"
  mkdir -p -- "$CHECKOUT/$RELEASE_TO"
  cp -R -- "$RELEASE_FROM/." "$CHECKOUT/$RELEASE_TO/" || die "step 1: could not copy the signed runner release; nothing was built"
  say "copied the signed runner release into $RELEASE_TO/: $(cd -- "$CHECKOUT/$RELEASE_TO" && ls -1 | tr '\n' ' ')"
fi
```

- It copies only the folder R30 verified. It does not build, sign, download or re-verify (the Dockerfile verifies with
  minisign). The signed-runner check is unchanged.
- The `say` line puts the file names (no secrets) in the deploy log: the evidence for acceptance criterion 1.
- The step never touches `SWITCHED`, so a failure before the build needs no rollback.

**3b. Server path with build settings (`sshBuildCustom`)**: replace the subshell exports with the local path's
override:

```bash
elif [ "$DRY_RUN" = 1 ]; then
  docker compose version >/dev/null 2>&1 || die "docker compose (version 2) is needed on this computer to build with build settings"
  would 'build app: docker compose -p guildwise-build -f <build override> build app (target runtime; build arguments RUNNER_RELEASE=own-key AOM_RUNNER_RELEASE_PUBKEY=****)'
else
  docker compose version >/dev/null 2>&1 || die "docker compose (version 2) is needed on this computer to build with build settings"
  [ -n "${UAT_RUNNER_PUBKEY:-}" ] || die '...the build argument AOM_RUNNER_RELEASE_PUBKEY needs the secret UAT_RUNNER_PUBKEY...'   # secretChecks, unchanged
  (
    BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aom-deploy.XXXXXX")"
    trap 'rm -rf -- "$BUILD_DIR"' EXIT
    write_build_override "$BUILD_DIR/override.yml"
    docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build "$SERVICE" </dev/null
  ) || die 'step N, service app: the build failed (target runtime); nothing was switched'
fi
```

- `sshScript` emits `...overrideWriter([buildUnits(env)[0]])` once (only when `env.app.build` is set, so legacy ssh
  scripts are byte-identical). `write_build_override` already writes `image: "$TAG"`, `context: "$CHECKOUT"`, the target
  and `NAME: "${AOM_BA_1_j}"`, and exports only `AOM_BA_1_j`. Its exports happen inside the subshell.
- The temp folder and its `trap` live **inside the subshell**: `sshGuard`'s `trap on_exit EXIT` in the parent must not
  be replaced.
- `TAG`, `CHECKOUT` and `SERVICE` are expanded by the script itself and never come from an argument. `PATH` and
  `DOCKER_HOST` are never set by an argument.
- `buildCommandLines` (ssh, `build_image_local`): the command becomes
  `docker compose -p guildwise-build -f <build override> build <service>`; details are unchanged
  (`target T; build arguments NAME=shown ...`). The preview, the dry run and the tests stay in step.
- The build still receives each argument under its declared name (`args: NAME`), which is requirement 9 / the
  "--build-arg NAME" of the card in compose form.

**3c. `compileSetup`**: after the existing post-parse checks, push the reserved-name issues of section 2.

**Byte stability:** setups without the new step and without ssh build settings produce identical files (no hash change,
approvals kept). Ssh environments that build here **with** build settings get a new script, so they need a new try and
approval once. That is the fix itself, and it is said in the docs. `SETUP_GENERATOR` stays `setup-1.4`.

### 4. Server (`apps/server/src/delivery/setup.ts`)

- New pure, exported `signedReleaseLint(setup, targets: Array<{ name: string; signing: unknown }>)`: for each guided
  environment with a `copy_runner_release` step, find its target by name (case-insensitive, as the runner compares
  target names), and if `targetSigning(t)?.required` is not true push
  `{ level: 'error', code: 'signed_release_unavailable', env, message: '<env>: copying the signed runner release belongs to a place that takes only signed runners; <target> does not. Turn on Runner signing for it under Places, or remove the step.' }`.
  Call it in `previewSetup` with `targetsOf(ctx.pool, projectId)`. A lint error already refuses `publishSetup`.
- Add `'signed_release_unavailable'` to `LintItem['code']` in `packages/shared/src/delivery/recipe.ts`.
- Reserved names need nothing extra here: `previewSetup` and `publishSetup` return/throw `compileSetup`'s issues
  (`invalid_setup`).
- `currentGeneratedHash`, `requestSetupDryRun`: no change (same compiler).

### 5. Web (`apps/web/src/components/environments/`)

- `answers.ts`: `Answers` gains `runnerRelease?: { on: boolean; dest: string }` (default dest `runner-release/`).
  `buildEnv` inserts `{ kind: 'copy_runner_release', dest }` **as the first step** when on and the hosting/method allow
  it (first, so a missing release stops before the database backup too; validation only requires "before the build").
  `withOwnScript` drops it. `answersFromEnv` reads it back.
- `BuildSettings.tsx`: a checkbox **Copy the signed runner release into the build context** with a **Folder in the
  approved version** field (default `runner-release/`, client check with `CheckoutSubdirSchema`). It is enabled only
  when the environment's place requires signed runners. Otherwise it is disabled with a reason: "Available for a place
  that takes only signed runners: turn on Runner signing for <place> under Places." For the "build on the server"
  method: "The release is copied into the build on this computer: choose Build here and copy it." `BuildSettings` gets
  a new prop `signedRunner: boolean`. `DockerDetails` passes it from the setup state's targets
  (`targets.find(t => t.name.toLowerCase() === answers.targetName.toLowerCase())?.signing?.required`). Thread it from
  wherever `DockerDetails` is rendered.
- `BuildEditor`: the name and secret-name fields show `reservedBuildArgReason(...)` as their error.
- Test ids: `runner-release-copy` (checkbox), `runner-release-dest` (field), `runner-release-unavailable` (reason text).

### 6. Runner

No product change (facts 1–3). The runner's script tests (`apps/runner/test/generated-scripts.test.ts`, fake docker and
ssh) cover the new step and B on both paths.

### 7. Docs (`docs/USER-GUIDE.md` 4.27)

After the Build settings bullets: a paragraph **Copy the signed runner release into the build context** (what it does,
only for a place that takes only signed runners, the folder setting with default `runner-release/`, it must stay inside
the approved version, it runs before the build, a deploy without a prepared signed release stops before anything is
built, a dry run only says what it would copy, not available for "Build it on the server"). A sentence **Names that
cannot be used** (the scripts' own variables such as `TAG`, `CHECKOUT`, `SERVICE`, `IMAGE`, `COMMIT`; `PATH`, `HOME`,
`IFS`, `TMPDIR`; anything starting with `DOCKER_`, `COMPOSE_`, `AOM_DEPLOY_`, `AOM_BA_`; for an argument name and for
the secret it reads; the save says which name and why). One sentence that a server environment that builds here with
build arguments needs `docker compose` on this computer, and needs a new try and approval once after this update.
Update the Guildwise-Cloud example: tick the new step, and drop the sentence saying the package must be put there by hand.

## Risks

- **Re-approval of ssh environments with build settings** (B changes their script). Expected, documented. Local
  environments and environments without build settings are byte-identical.
- **`docker compose` now needed on the workstation** for ssh + build settings. The script checks first and says so.
  The prod workstation already runs local compose deploys.
- **Stored setups with a now-reserved name** still load. They are refused at preview, save and setup dry run with a
  message naming the argument. An already approved bundle keeps its old script until it is saved again.
- **Symlinks in the repository**: handled by refusing an existing destination and symlinked parents (fact 5).
- **Target signing turned off after save**: the step fails at deploy time with the "no signed runner release" message,
  and the next save is refused by the lint.
- Out of scope, as a backlog suggestion: the recipe's general `env.secrets` names (not used by a build argument) are
  exported under their own names too, so a secret named `DOCKER_HOST` still reaches docker. Same list, separate change.

## Acceptance criteria → design

| Criterion | Design |
| --- | --- |
| Guildwise-Cloud test site with own-key args + new step builds and deploys on prod; log shows `runner-release/` | §3a step (log line lists the copied files) + the R30 folder; manual UAT by the tester (no product change in Guildwise-Cloud) |
| Step offered only for signed-runner targets; otherwise unavailable with a reason | §5 disabled checkbox with reason; §4 `signedReleaseLint` refuses the save; §3a runtime check |
| Copies to the configured path before the build; absolute / `..` refused with a message | §3a; §1 `CheckoutSubdirSchema` + ordering rules |
| No verified folder → clear failure, build does not run | §3a `die` before any build line; `SWITCHED` untouched |
| Server script: `TAG` / `DOCKER_HOST` argument does not change tag, context, host | §3b compose override with `AOM_BA_1_j` only |
| Reserved names refused during validation, message names the argument | §2 `compileSetup` issues (server preview/save) + web field error |
| Non-clashing args still reach the build under their names, local and ssh | §3b (`args: NAME`), local path unchanged |
| USER-GUIDE 4.27 | §7 |

## Tests (for the builder; unit and script tests only)

Shared (`packages/shared/test/`, new `setup-runner-release.test.ts` and additions to `setup-build-settings.test.ts`):

1. Schema/shape: `copy_runner_release` with default dest parses (dest `runner-release/`). `/abs`, `../x`, `a/../b`, `.`,
   `.git/x`, `a//b` refused with the messages. Twice refused. After `compose_up_local` / `compose_run` /
   `build_image_local` refused. On ssh `build_on_server` and registry-pull-only refused. In a direct env refused.
2. Compile: local and ssh scripts contain the step before the build and pass `bash -n`. A setup without the step has an
   unchanged hash (snapshot or compare against `FIRST_ADOPTER` as compiled before).
3. Reserved names: each of `TAG CHECKOUT PATH DOCKER_HOST SERVICE_2 COMPOSE_FILE AOM_DEPLOY_X AOM_BA_1_1` as an argument
   name, and `DOCKER_HOST` as a secret name, gives a `compileSetup` issue naming it; `RUNNER_RELEASE`,
   `AOM_RUNNER_RELEASE_PUBKEY`, `BUILDKIT_INLINE_CACHE`, `HTTP_PROXY`, `tag` pass.
4. **The list stays honest:** compile one fixture per script kind (local legacy, local with build settings + also
   rebuild, ssh ship / registry / build on server / build here with build settings, own script, direct), collect every
   `NAME=` assignment and `$NAME` / `${NAME` read with an UPPER-CASE name, minus the fixture's own build-argument and
   secret names and the in-container `POSTGRES_USER` / `POSTGRES_DB`, and assert `reservedBuildArgReason` is non-null
   for each. A new script variable then fails this test until it is listed.
5. `buildCommandLines` ssh line is the compose form. The old "passes the arguments by name only" test becomes: no
   `export RUNNER_RELEASE=` / `export AOM_RUNNER_RELEASE_PUBKEY=` in the script, `export AOM_BA_1_1=` present.

Runner (`apps/runner/test/generated-scripts.test.ts`, the existing fake docker/ssh worlds; teach the fake docker
`compose ... -f F build S` to copy `F` and the `AOM_BA_*` and `DOCKER_HOST` environment to a log):

6. **B, forced past validation:** build the ssh script directly with `compileEnvScript` on an env whose build arguments
   are `TAG`, `CHECKOUT`, `PATH`, `DOCKER_HOST` (literals like `evil`). Run it with the fake docker. Assert: the
   override's `image:` is `guildwise-hq:<short>`, `context:` is the checkout, the fake docker saw no `DOCKER_HOST`
   (or the original), the build ran (PATH intact), and the override lists each name with `${AOM_BA_1_j}` and the env
   carried the values. Same for the local script (regression).
7. Non-clashing names on both paths (`RUNNER_RELEASE`, secret `AOM_RUNNER_RELEASE_PUBKEY`) reach the override under
   their names (local existing test, plus ssh).
8. **A:** with `AOM_DEPLOY_RUNNER_RELEASE_DIR` pointing at a temp folder holding `manifest.json`,
   `manifest.json.minisig`, `aom-runner-1.0.0.tgz`: local and ssh real runs copy it to `<checkout>/runner-release/`
   before the first build call (check the order in the fake docker's call log), and the log shows the file names.
   Missing variable → exit 1 with the "no signed runner release" message and no build call. Destination already
   present, or a symlink in the checkout → refused, no build call. Dry run without the variable → passes and prints
   the `would:` line.

Server (`apps/server/test/setup-build-settings-lint.test.ts` or a new file): `signedReleaseLint` errors for a target
without signing, signing not required, an unknown target; nothing when required (name compared case-insensitively).

Web (`answers` tests): `buildEnv` puts the step first and `answersFromEnv` round-trips dest; own-script drops it;
`BuildSettings` disabled reason when `signedRunner` is false; reserved-name error on a `TAG` row.

Left for the tester: E2E on the Environments page (offer/disable the step, refuse a `TAG` argument on save) and the
prod-workstation UAT of the Guildwise-Cloud test site (acceptance criterion 1: record the deployed commit and URL).
