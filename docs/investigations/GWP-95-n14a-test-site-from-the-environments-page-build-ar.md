# N14a. Test site from the Environments page: build arguments, build target and services to rebuild

## The question

The guided test site (`delivery/setup.json`, compiled by `compileSetup` into `scripts/<env>.sh` and `recipe.yaml`) rebuilds a
single compose service. On this computer it writes the override

```yaml
services:
  app:
    build: "<checkout>"
    image: "<image>:<short>"
```

and runs `dc -f override up -d --build --no-deps app`. Three things are missing:

- build arguments (literal values, or a deploy secret that is resolved only when the deploy runs);
- a build target (Dockerfile stage);
- other services that must be rebuilt from the same checkout (Guildwise-Cloud's `video-worker`, built from the same
  Dockerfile with `target: video-worker`).

A project like Guildwise-Cloud therefore fails on every merge: its `runner-release` stage runs in `official` mode and
refuses ("core release v1.10.2 publishes no signed runner assets").

How do we add these to the setup model, the generated script, the preview and dry run, the deploy log and the UI, without
changing a single byte for setups that do not use them?

## Findings

### Where things live today

| Concern | Code |
| --- | --- |
| Setup model (what the card calls "the recipe") | `packages/shared/src/delivery/setup.ts`: `SetupAppSchema`, `SetupEnvSchema`, `DeliverySetupSchema`, `validateEnvShape` |
| Compiled recipe (what the runner reads) | `packages/shared/src/delivery/recipe.ts`: `RecipeSchema`, `normalizeRecipe`, `parseRecipe`, `lintRecipe` |
| Compiler | `setup-compile.ts`: `localScript` / `localStep('compose_up_local')` / `localGuard` / `localTail`, `sshScript` / `sshStep`, `recipeEnv`, `compileSetup`, `compiledHash`; `setup-compile-direct.ts`: `directScript` |
| Preview, save, dry run | `apps/server/src/delivery/setup.ts`: `previewSetup`, `publishSetup` (refuses on lint errors), `currentGeneratedHash`, `requestSetupDryRun`; probe reports per env through `reportsFor` |
| Secrets at deploy time | `apps/runner/src/delivery/exec.ts`: `secretsFor` resolves the recipe's `secrets` names (`deploySecrets.valuesFor`, then `envFile`), `registerSecret` on every value, `scriptEnv` exports them under their names, `runScript` passes every line through `redactSecrets` before the log file, the tail and the server |
| UI | `apps/web/src/components/environments/FoundApps.tsx` ("How is it started?"), `EnvDetails.tsx` `DockerDetails` ("Which part is your app?"), `answers.ts` (`Answers`, `buildEnv`, `answersFromEnv`), `EnvironmentDialog.tsx` (`pickStack`) |

### Facts that shape the design

1. **The approval hash covers `setup.json` itself.** `compileSetup` writes `setup.json` as `JSON.stringify(setup, null, 2)`
   into the bundle and hashes it with the scripts (`compiledHash`). Any new field that parses to a default (`[]`, `{}`,
   `false`) changes `setup.json` for every existing setup and so the hash, and every approval is gone. New fields must be
   `.optional()` with **no default**, and the UI must leave them out when empty.
2. **`SETUP_GENERATOR` is in the header of every script** (`header()`), and `compileSetup` forces it. Bumping it to
   `setup-1.5` changes every legacy script and shows the "improved steps" nudge. **Do not bump it.** The new behaviour is
   switched on by the presence of the new fields, not by a generator version.
3. **The vault reference mechanism already exists.** A recipe environment's `secrets: [NAME]` is resolved by the runner at
   run time (sealed value held on the workstation, else the `envFile`), refused as `missing_secret:NAME` when absent,
   registered for redaction and exported to the script as `$NAME`. The values never reach the server (the Secrets panel
   seals them in the browser for the runner). So "a vault secret/key reference" = the name of a project deploy secret. The
   compiler only has to add the referenced names to the compiled recipe's `secrets`. **No new runner capability and no
   new runner protocol are needed** for the reference itself.
4. **R30 signing already exports `RUNNER_RELEASE=own-key` and `AOM_RUNNER_RELEASE_PUBKEY`** to the script env when the
   target requires signed runners (`exec.ts` `scriptEnv`, `p.signing`). The generated script never forwards them to the
   build. The new build arguments are the general fix. They work whether or not the target has signing on.
5. **Compose merges a mapping-form `build:` from an override key by key.** An override `build: {context, target, args}`
   keeps the base file's other build keys (for example `additional_contexts: media: ./core/media` of Guildwise-Cloud's
   `video-worker`) and overrides only what it names. A target left empty keeps the base file's target.
6. **Compose interpolates `${VAR}` in a compose file from the shell environment first** (then `.env`), once, and does
   not re-interpolate the substituted value. So an override that contains only `NAME: "${AOM_BA_1_1}"` and an exported
   `AOM_BA_1_1` gives the build the value without the value ever being written to a file or a command line. Quotes,
   spaces and `$` in the value cannot break the YAML or the shell.
7. **`docker compose config --services` hides services whose profile is off** (Guildwise-Cloud's `video-worker` has
   `profiles: ["video"]`). `docker compose --profile '*' config --services` lists all of them. A service named on the
   `up` command line is started even if its profile is off.
8. **The probe already lists every compose service** (`ProbeComposeFile.services[].name`, read from the file), so the
   server can check service names when the setup is previewed and saved (`reportsFor` gives the report per env).
9. **Nothing on the runner side copies `AOM_DEPLOY_RUNNER_RELEASE_DIR` into the checkout.** Guildwise-Cloud's own-key
   build also needs `runner-release/` in the build context. The card states this as a UAT precondition. It is **out of
   scope** here (see Risks and the follow-up).
10. **Remote (ssh) scripts pass everything through `ssh` argv** (`remote()` sends the script base64-encoded as an
    argument), so there is no secret-safe channel to a server today. A secret build argument for `build_image_server`
    would show up in the server's process list.

## Options compared

### A. How the build arguments reach the build

| Option | Secret exposure | Quoting risk | Target support | Verdict |
| --- | --- | --- | --- | --- |
| A1. `docker compose build --build-arg NAME=value` | Value on argv (visible in `ps`) | Each value must be shell-quoted | No `--target` flag on `compose build`, so an override is needed anyway | No |
| A2. Values written into the override YAML | Secret written to a temp file | YAML and `$$` escaping of user text | Yes | No |
| A3. `--build-arg NAME` (name only, value from env) | None | None | Override still needed for the target | Relies on less documented compose behaviour; arg names can clash with script variables (`SERVICE`, `TAG`, `PATH`) |
| **A4. Override with `args: {NAME: "${AOM_BA_s_a}"}` plus an exported `AOM_BA_s_a`** | None (env only, then redaction) | None (the YAML holds only fixed tokens; a literal is `shq`'d once into `export`) | Same override (`target:`) | **Chosen** |

### B. Where the per-service settings sit in the model

| Option | Legacy bytes | Verdict |
| --- | --- | --- |
| B1. Replace `app.service` with `app.services[]` | Changes every `setup.json` | No |
| **B2. Keep `app.service` as the primary. Add optional `app.build` (its args and target) and optional `app.alsoRebuild[]` (other services, each with its own image name and build)** | Unchanged when absent | **Chosen** |

### C. "Flag an argument as secret"

A literal flagged as secret would still be stored in `setup.json` (the vault) and in the script. That breaks the
constraint "secrets are never stored in the recipe". **Decision:** in the UI, "Secret" is a value *kind*. Choosing it
replaces the value box with a secret name (an existing deploy secret, or a new UPPER_SNAKE name), so it is stored as a
reference. "Flagged as secret" and "from the vault" are therefore the same thing and are masked the same way. A literal
that looks like a credential is already refused by the bundle secret scan (`findSecret` → `secret_in_file`).

### D. Server (ssh) environments

Supporting several services on ssh would mean shipping, switching (the override file or `.env`) and rolling back several
images on the server: a second feature. **Decision for this card:**

- **this computer:** everything (arguments, target, several services);
- **ssh:** arguments and target for the **primary service only**. With `build_image_local` both kinds are allowed:
  `docker build --target T --build-arg NAME ...` takes the value from the environment, so it is never on argv. With
  `build_image_server` only literal arguments are allowed (finding 10); a secret reference there is refused with a plain
  message. `alsoRebuild` on ssh is refused;
- **direct (no Docker):** build settings are refused (there is no image build).

A follow-up backlog item covers several services on ssh.

## Recommendation and design

### 1. Data model (`packages/shared/src/delivery/setup.ts`)

```ts
/** A Docker build argument name (a shell and Dockerfile identifier). */
export const BuildArgNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'a build argument name has letters, digits and _ and does not start with a digit');

/** A value is plain text, or the NAME of a deploy secret that the workstation resolves when the deploy runs. */
export const BuildArgSchema = z.union([
  z.object({
    name: BuildArgNameSchema,
    value: z.string().max(1000).refine((v) => !/[\0\r\n]/.test(v), 'a build argument is one line'),
  }).strict(),
  z.object({ name: BuildArgNameSchema, secret: z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE') }).strict(),
]);
export type BuildArg = z.infer<typeof BuildArgSchema>;

export const BuildTargetSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, 'a build target is the name of a Dockerfile stage (letters, digits, . _ -)');

export const ServiceBuildSchema = z.object({
  args: z.array(BuildArgSchema).min(1).max(30).optional(),
  target: BuildTargetSchema.optional(),
});
export type ServiceBuild = z.infer<typeof ServiceBuildSchema>;

export const AlsoRebuildSchema = z.object({
  service: ServiceNameSchema,
  /** Its own image name, so its versions and rollback are separate (default `<app imageName>-<service>`). */
  imageName: ImageNameSchema,
  build: ServiceBuildSchema.optional(),
});

// SetupAppSchema gains (both optional, NO default):
  /** Build settings of the primary service. Absent: built as today (context = the approved version, nothing else). */
  build: ServiceBuildSchema.optional(),
  /** Other services of the same compose file that are rebuilt from the approved version and restarted with the app. */
  alsoRebuild: z.array(AlsoRebuildSchema).min(1).max(8).optional(),
```

`validateEnvShape` (plain-words messages, `superRefine` already calls it) adds:

- duplicate argument names within one service;
- an `alsoRebuild` service equal to `app.service`, listed twice, or equal to the `db_backup` service;
- an `alsoRebuild` image name equal to `app.imageName` or to another one;
- `runtime === 'direct'` with `build` or `alsoRebuild` ("build settings belong to an app that runs in Docker");
- `hosting === 'ssh'` with `alsoRebuild` ("rebuilding more than one part is available for apps on this computer");
- `hosting === 'ssh'`, `updateMethodOf === 'build_on_server'` and a `secret` argument ("a secret cannot be sent to the
  server safely: build on this computer, or use a plain value");
- `hosting === 'ssh'` with `build` but no build step (`registry` method without `build_image_local`): "build settings need
  a step that builds the image".

`.min(1)` on both arrays forces "absent, not empty", which keeps the bytes stable (finding 1).

Add a helper in `setup.ts`: `buildSecretNames(env): string[]` (every `secret` of `app.build` and `alsoRebuild[].build`, in
order, de-duplicated).

### 2. Compiled recipe (`setup-compile.ts` `recipeEnv`, `recipe.ts`)

`recipeEnv` emits `secrets` as `env.secrets` followed by `buildSecretNames(env)`, de-duplicated, and only when non-empty,
exactly as today: `...(all.length ? { secrets: all } : {})`. For a legacy setup this is the same list, so the same YAML.
`RecipeSchema` and `RecipeEnv` do not change. The runner resolves, refuses, registers and exports the names as it does
today (finding 3).

`lintRecipe` needs no new input. The checks that need the compose file run on the server (section 5).

### 3. Generated script, this computer (`localScript`, `localStep`, `localGuard`, `localTail`)

**Rule:** when `app.build` and `app.alsoRebuild` are both absent, every function returns exactly what it returns today.
Put the new code behind one predicate `const custom = hasBuildSettings(env)` and branch there. Do not change existing
lines that both paths share, so the legacy snapshot stays byte-identical.

When `custom` is true:

**Variables block** (after `SERVICE=`/`IMAGE=`), for each extra service `i` (1-based):
```bash
SERVICE_2='video-worker'
IMAGE_2='guildwise-app-video-worker'
```
After `commitChecks()`: `TAG_2="$IMAGE_2:$SHORT"`.

**Checks before anything changes** (next to the existing `dc config --services` line), for every rebuilt service
including the primary:
```bash
svc_known() { { dc --profile '*' config --services 2>/dev/null || dc config --services; } | grep -x -- "$1" >/dev/null; }
svc_known "$SERVICE_2" || die "the compose file has no service called $SERVICE_2"
```
Keep the existing primary-service line unchanged (legacy path); in the custom path `svc_known "$SERVICE"` may replace it.

**State:** `PREVIOUS_2="$(running_image_of "$SERVICE_2")"`, with `running_image_of` = today's `running_image` with a
parameter (in the custom path only), the same character-class cleanup, and a `say "running now ($SERVICE_2): ..."` line.
The "already deployed" test also requires `[ "$PREVIOUS_2" = "$TAG_2" ]` for every extra service.

**Step `compose_up_local`** (replaces today's block in the custom path):
```bash
# step 2: rebuild app, video-worker from the approved version, then restart only those
if [ "$DRY_RUN" = 1 ]; then
  would 'build app: docker compose -p aom-uat -f /srv/aom-uat/docker-compose.yml -f <override> build app (target runtime; build arguments RUNNER_RELEASE=own-key AOM_RUNNER_RELEASE_PUBKEY=****)'
  would 'build video-worker: ... (target video-worker; no build arguments)'
  would "restart only app, video-worker (nothing else is stopped)"
  dc config -q || die "the compose file does not validate"
else
  [ -n "${UAT_RUNNER_PUBKEY:-}" ] || die "step 2, service app: the build argument AOM_RUNNER_RELEASE_PUBKEY needs the secret UAT_RUNNER_PUBKEY, which is not set on this computer; nothing was changed"
  export AOM_BA_1_1='own-key'
  export AOM_BA_1_2="$UAT_RUNNER_PUBKEY"
  OVERRIDE="$WORK/override.yml"
  {
    printf 'services:\n'
    printf '  %s:\n    image: "%s"\n    build:\n      context: "%s"\n' "$SERVICE" "$TAG" "$CHECKOUT"
    printf '      target: "%s"\n' 'runtime'
    printf '      args:\n'
    printf '        %s: "${%s}"\n' 'RUNNER_RELEASE' 'AOM_BA_1_1'
    printf '        %s: "${%s}"\n' 'AOM_RUNNER_RELEASE_PUBKEY' 'AOM_BA_1_2'
    printf '  %s:\n    image: "%s"\n    build:\n      context: "%s"\n' "$SERVICE_2" "$TAG_2" "$CHECKOUT"
    printf '      target: "%s"\n' 'video-worker'
  } > "$OVERRIDE"
  dc -f "$OVERRIDE" build "$SERVICE" </dev/null || die "step 2, service $SERVICE: the build failed (target runtime); nothing was switched, the previous version still runs"
  dc -f "$OVERRIDE" build "$SERVICE_2" </dev/null || die "step 2, service $SERVICE_2: the build failed (target video-worker); nothing was switched, the previous version still runs"
  SWITCHED=1
  dc -f "$OVERRIDE" up -d --no-build --no-deps "$SERVICE" "$SERVICE_2"
fi
```

Notes for the builder:

- Every compile-time value (argument names, targets, literals, service names) enters the script through `shq()`. The
  `${%s}` in a single-quoted printf format writes the literal text `${AOM_BA_1_1}` into the YAML for compose to
  interpolate. Names and targets pass strict regexes on top of that (two layers, as `setup.ts` already promises).
- `AOM_BA_<service index>_<arg index>` are private names. They cannot clash with an argument name such as `PATH` or with
  the script's own variables. Export them only in the non-dry-run branch, right before the build.
- Build **all** services first, then switch. A failing argument or build stops before `SWITCHED=1`, so nothing has to go
  back and the message names the service and the step. That is stronger than today's single `up --build`.
- The override is `$WORK/override.yml`, a path `TEMP_OVERRIDE_CASE_PATTERNS` and `check_origin` already accept.
- The dry-run `would` text is produced by the shared function in section 4, so the preview, the script and the tests show
  the same command.
- `compose_run` (database updates) in the custom path must use the same override (the build settings of the service it
  runs in), so a migration runs in an image built with the same arguments. Reuse the override writer.

**`localGuard` rollback** (custom path): `rollback.yml` names every switched service whose `PREVIOUS_i` is non-empty and
differs from its tag, then `dc -f "$WORK/rollback.yml" up -d --no-build --no-deps <those services>`. A service with no
previous image gets the existing "no previous version to go back to; $SERVICE_i may be running $TAG_i" line. The health
check, `wait_healthy 60` after the rollback, the "database was NOT rolled back" line and the exit code logic stay as they
are.

**`localTail`**: on health failure, `die "the update failed after restarting app, video-worker (the previous versions are put back when they can be)"`.
Image pruning runs once per image name (`IMAGE`, `IMAGE_2`, ...), with the same keep and never-running rules.

### 4. The build command shown (shared)

New pure function in `setup-compile.ts` (exported from `@aom/shared`):

```ts
export interface BuildCommandLine {
  service: string;
  /** e.g. `docker compose -p aom-uat -f /srv/aom-uat/docker-compose.yml -f <override> build app` */
  command: string;
  target: string | null;
  /** `RUNNER_RELEASE=own-key`, `AOM_RUNNER_RELEASE_PUBKEY=****`; a secret is always `****`. */
  args: Array<{ name: string; shown: string; secret: string | null }>;
  /** One line with all of the above, as the dry run prints it. */
  text: string;
}
export function buildCommandLines(env: SetupEnv): BuildCommandLine[];
```

Legacy environments return the build they do today (`build app`, no target, no arguments), so the preview can show a
command for every Docker environment. The ssh `build_image_local` variant renders
`docker build -t <image>:<version> --target T --build-arg NAME=shown ... <the approved version>`. The runner itself does
not need to call it.

### 5. Server (`apps/server/src/delivery/setup.ts`)

- `SetupPreviewDtoSchema` (`packages/shared/src/setup/deploy-api.ts`) gains
  `buildCommands: z.record(z.string(), z.array(BuildCommandLineSchema)).optional()` (by environment name). `previewSetup`
  fills it for guided Docker environments from `buildCommandLines`. Literals are shown in full and secrets as `****`.
  Nothing secret exists on the server to leak.
- **Service check (save and lint):** after `reportsFor`, for each guided Docker env with `alsoRebuild` (and for
  `app.service`), find the compose file in that env's report (normalize `~` like `answers.ts normPath`). If the report has
  the file and a named service is not in `services[].name`, push
  `{ level: 'error', code: 'unknown_service', env, message: '<env>: the compose file has no service called <name>' }`.
  `publishSetup` already refuses on any lint error, so the save is refused too. When no report knows the file, push a
  `warn` with the same code ("could not check ... it is checked again before the deploy changes anything"). The script's
  `svc_known` check is the last line of defence.
- **Secret not set:** a `warn`, code `secret_not_set`: "<env>: the build argument X uses the secret Y, which no computer of
  this project holds yet: set it under Secrets before the first deploy". It is a warning, not an error, because the
  Secrets panel lists only names from the **saved** recipe, so the secret can only be set after the save. The deploy
  refuses with `missing_secret:Y` until it is set. Use whatever `getDeliverySettings` already reads to list secrets held
  per workstation.
- Add `'unknown_service' | 'secret_not_set'` to `LintItem['code']` in `recipe.ts` (the DTO's `code` is a plain string).
- `currentGeneratedHash`, `verifiedOnlyEnv` and `requestSetupDryRun` need no change: they recompile with the same
  compiler.

### 6. Runner (`apps/runner/src/delivery/exec.ts`): one small change

- No change to secret resolution: the compiled recipe's `secrets` carries the referenced names.
- **Failure message:** in `runScript`'s `line()`, remember the last (redacted) line that starts with `AOM: `. When the
  script fails, use `summary = \`the script exited with ${code}: ${lastAomLine}\`.slice(0, 300)`. The deploy record on the
  Environments page then reads, for example, "the script exited with 1: step 2, service video-worker: the build failed
  (target video-worker); nothing was switched ...". This applies to every script and is backward compatible: no
  `AOM: ` line keeps today's text.
- The log, the tail and the result are already redacted (`redactSecrets` with every resolved secret registered). Add a
  test that proves it for a build-argument secret.

### 7. Web (`apps/web`)

- `answers.ts`: `Answers` gains
  `appBuild: BuildAnswers` and `alsoRebuild: Array<{ service: string; imageName: string; build: BuildAnswers }>`, with
  `BuildAnswers = { target: string; args: Array<{ name: string; kind: 'text' | 'secret'; value: string }> }`.
  `emptyAnswers` sets empty ones. `buildEnv` writes `app.build` and `app.alsoRebuild` **only when non-empty** (no empty
  target, no empty args array: finding 1). `answersFromEnv` reads them back.
  `guessExtraImage(stack, app imageName, service)` defaults to `<imageName>-<service>`, cleaned like `guessImageName`.
- `EnvDetails.tsx` `DockerDetails`, under "Which part is your app?": a section **Build settings** (closed by default,
  opened when the env already has settings):
  - for the app: **Build target (optional)** text box, **Build arguments** rows `[name] [Text | Secret] [value or secret
    name]` with Add/Remove. A secret name is chosen from the project's deploy secret names or typed (UPPER_SNAKE). The
    hint says the value is set under Secrets after saving and never stored in the setup;
  - **Also rebuild from the approved version**: one checkbox per other service of the stack (not the app, not the
    database service). Profiled services are listed too. A ticked service shows its image name and the same target and
    arguments editor. The service picked today stays the primary, preselected as now;
  - inline validation with the same regexes (import the schemas from `@aom/shared`).
  - Show it only for Docker environments. For ssh, hide "Also rebuild" and, with the build-on-server method, hide the
    Secret kind.
- The preview (wherever `SetupPreviewDto` is shown: `EnvironmentDialog.tsx` / `components/delivery/setup/AdvancedSetup.tsx`)
  renders `buildCommands[env]` as a monospace block titled **Build command** (`data-testid="build-commands"`), one
  `text` line per service. Update `mocks/handlers-deploy-setup.ts` and `mocks/env-store.ts`.
- The dry-run result already shows the log tail. The `would: build ...` lines carry the masked command.

### 8. Docs

`docs/USER-GUIDE.md` 4.27: a subsection "Build arguments, build target and other parts to rebuild", using Guildwise-Cloud
as the example (app: target `runtime`, `RUNNER_RELEASE=own-key` as text, `AOM_RUNNER_RELEASE_PUBKEY` from the secret
`UAT_RUNNER_PUBKEY`; `video-worker` ticked, target `video-worker`). Cover: values from secrets are resolved on the deploying
computer and shown as `****` in the preview, the dry run, the log and the record; build first, switch after; rollback;
what ssh supports; that `runner-release/` must be in the build context for own-key builds (the precondition).

## Risks

- **Byte-identical legacy output** is the main regression risk. Guard it with a golden test that compiles the real-shape
  legacy setup (the GWP `test-site` shape: this computer, `db_backup` + `compose_up_local`, http health) and compares the
  script, `recipe.yaml`, `setup.json` and `hash` with values captured **before** the change (commit the fixture first, in
  a separate commit). Do the same for one ssh override setup and one direct setup.
- **Compose version:** `--profile '*'` needs a recent Compose v2; the fallback `|| dc config --services` covers older
  ones (a profiled service is then reported as missing, with a clear message).
- **Own-key precondition:** the Guildwise-Cloud build still needs `runner-release/` in the checkout. R30 prepares a
  verified release folder (`AOM_DEPLOY_RUNNER_RELEASE_DIR`), but nothing copies it into the build context, and a
  `custom_command` step cannot expand variables (argv, no shell). Without it the build fails in the `runner-release` stage
  with the new message naming the service and step, and nothing is switched. Follow-up backlog item: "copy the signed
  runner release into the build context" (a typed step).
- **`compose_run` with a custom build** must reuse the same override, or migrations run in an image built differently.
- **Secret arguments are visible to processes of the same user** through `/proc/<pid>/environ`, as every deploy secret is
  today. That is not a new exposure.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| "How is it started?" step: add build arguments (text or secret), set a target, pick one or more services to rebuild | §7 `DockerDetails` Build settings, `answers.ts`; §1 model |
| Guildwise-Cloud test site with `RUNNER_RELEASE=own-key`, the pubkey from a secret and the right target deploys; the pre-check no longer refuses | §3 override with `target` + `args` via `AOM_BA_*`; §2 secret names in the recipe so the runner resolves them; precondition in Risks |
| Several services (app + video-worker) rebuilt and restarted | §3 `alsoRebuild`: build each, then `up -d --no-build --no-deps app video-worker`; rollback covers all |
| Dry run shows the exact build commands; secrets masked; no secret in clear in the preview, script, log or record | §4 `buildCommandLines`, §5 `buildCommands` in the preview, the script's `would` lines; the script holds only `$NAME`; §6 redaction |
| A failing deploy (bad argument, failing build, failing health) rolls back as today and names the service and step | §3 build-before-switch with `die "step N, service S: ..."`; `localGuard` rollback for all switched services; §6 summary from the last `AOM:` line |
| Legacy setup: same script (snapshot), deploys as before | §1 optional, no defaults, `.min(1)`; no generator bump; §3 `custom` predicate; golden test in Risks |
| USER-GUIDE 4.27 | §8 |

## Tests (for the builder; E2E is the tester's)

- **shared** (`packages/shared` test next to `setup.ts` and `setup-compile.ts` tests): schema accepts and rejects (bad
  name `1X`, `A-B`; a value with a newline; empty arrays; a duplicate name; `alsoRebuild` = app; ssh + alsoRebuild;
  build_on_server + secret; direct + build); `recipeEnv` secrets union; `buildCommandLines` masking; a legacy setup round
  trip gives the identical `setup.json`, scripts and hash (golden fixture).
- **runner `generated-scripts.test.ts`** (real bash against the fake docker): (a) legacy byte-identical (golden); (b) app +
  video-worker with arguments and targets: the fake docker records `compose ... build app`, `build video-worker`, then
  `up -d --no-build --no-deps app video-worker`, and the override file holds `${AOM_BA_...}` tokens, never a value;
  (c) a literal `it's a "$HOME" value` reaches the build environment unchanged and nothing is expanded; (d) a failing build
  of video-worker stops before the switch, exits non-zero and names `service video-worker`; (e) unhealthy after the switch
  rolls back both services; (f) dry run prints `AOM_RUNNER_RELEASE_PUBKEY=****` and changes nothing. The fake docker may
  need to record the environment of a `build` call (`env | grep ^AOM_BA_`) and the override content. Extend
  `fixtures/fake-docker.sh` accordingly.
- **runner `deploy-exec.test.ts`**: a recipe with `secrets: [UAT_RUNNER_PUBKEY]` from a build argument is resolved, its
  value never appears in the log file, the tail or the summary, a missing one refuses `missing_secret:UAT_RUNNER_PUBKEY`,
  and the summary includes the last `AOM:` line.
- **server** (the setup preview test): `buildCommands` present and masked; `unknown_service` error when the probe report's
  compose file lacks the service, and publish refused; `secret_not_set` warning.
- **web** `deploy-setup.test.tsx`: add an argument of each kind, a target, tick a second service → the submitted setup has
  `app.build` / `app.alsoRebuild`; with nothing set the submitted setup has neither key; the preview shows the build
  command with `****`.
- Leave for the tester: the Environments E2E for the new section; UAT steps (1) to (3) of the card.

## Size

Large: shared model + compiler (the main part), server preview/lint, a small runner change, the web editor, docs and
tests across four packages.
