# GWP-213: Build settings, BuildKit secret mounts as a second secret kind

## Question

Docker records the value of a build argument in the image history (when a `RUN` of the final stage uses it) and in the
BuildKit build history, on every build path. How do we offer a second kind of build secret, a BuildKit secret mount
(`RUN --mount=type=secret,id=NAME`), that never reaches argv, a kept file, shown compose output, a log, the preview, the
image history or the build history, on each path that builds an image, while saved setups compile byte-for-byte as
before?

Two design choices were left open: the model shape, and how each path supplies the value (environment source or temp
file).

## Findings

### Where images are built today

Every guided Docker build that uses **build settings** already goes through a compose build override. No path runs a bare
`docker build` with build settings:

| Path | Function (packages/shared/src/delivery/setup-compile.ts) | How it builds | Where the arg value lives |
|---|---|---|---|
| This computer, restart | `composeUpCustom` (step `compose_up_local`) | `dc -f "$OVERRIDE" build "$SERVICE"`, then `dc -f "$OVERRIDE" up -d --no-build` | `export AOM_BA_n_m=...` in `write_build_override`, and the override holds `${AOM_BA_n_m}` |
| This computer, compose_run | `composeRunCustom` | `dc -f "$OVERRIDE" build "$RUN_SERVICE"` then `run` | same |
| Server, built here ("Build here and copy it" and registry) | `sshBuildUnit` (from `sshBuildCustom` / `sshStepMany`, step `build_image_local`) | `docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build svc` (standalone, no user compose file) | same `write_build_override` |
| Server, built on the server | `sshBuildServerUnitArgs` + `serverArgFeed(s)` + `remote_fed` (GWP-194) | on the server: `dc -f user.yml -f "$tmpd/build.yml" build svc` | NUL-separated on ssh stdin, `read -d ''` and `export AOM_BA_n_m`, then `exec </dev/null` |

- The deploying computer (the runner) resolves each name in the recipe's `secrets` list into the script environment
  under its own name, and registers every value with the redaction (`apps/runner/src/delivery/exec.ts` `secretsFor`, line
  ~252: `registerSecret(v)`). The list is `secretsOf(env)` = `env.secrets` + `buildSecretNames(env)`. So **redaction of a
  new secret is automatic as soon as its name is in `buildSecretNames`**. No runner code change is needed for redaction
  (requirement 6).
- `reservedBuildArgReason` (`script-names.ts`) already reserves the whole `AOM_BA_` prefix, so any private variable named
  `AOM_BA_…` cannot clash with a user name.
- `earlierScriptsOf` rebuilds an earlier variant of the script (`earlierSshBuildCustom`, `docker build --build-arg NAME`)
  only to tell "an improved version is available" from "edited by hand". A setup with mount secrets never had an earlier
  script.
- `setup-compile-direct.ts` (runtime `direct`) has no Docker build. `validateEnvShape` already refuses build settings
  there ("Build settings belong to an app that runs in Docker."), so it needs no change.
- `custom` mode and `ownScript` refuse build settings too (`validateEnvShape`), and `buildCommandLines` returns `[]` for
  them.

### The post-merge image build is not a delivery path

`apps/runner/src/checks/post-merge-images.ts` (`runImageBuilds`/`buildOne`/`buildArgv`/`resolveCompose`) is the CI
check that builds the images a merge touched, from the repository's own check configuration (`ImageSourceSchema`). It
has no environment, never reads the delivery setup and never gets deploy secrets: its build args are plain values from
the repository, and it is not a place to put a deploy secret. **The runner's local image build in the sense of this card
is the delivery step `build_image_local`**. That step is the generated script the runner runs (`sshBuildUnit` above).
This design maps AC 3 to that step and leaves `post-merge-images.ts` unchanged. Consequence for users: the post-merge check
builds a Dockerfile with `RUN --mount=type=secret,id=NAME` **without** the secret. Without `required=true` the mount is
simply absent, which is how secret build args behave there today (they are not passed either). The preview line therefore
does not add `required=true` (see "Dockerfile line" below).

### Docker / Compose facts the design relies on

- Compose build secrets: a top-level `secrets: <key>: environment: <VAR>` entry and `services.<svc>.build.secrets: [<key>]`
  (short syntax). BuildKit sees the secret with **id = key**, mounted at `/run/secrets/<key>`. This is the documented form
  (Compose "Manage secrets", "Compose Build Specification").
- The long syntax (`source`/`target`) has a history of `target` being ignored by `compose build` (docker/compose#9386
  discussion, late 2023). **Do not use it**: use the short syntax with the top-level key equal to the BuildKit id.
- Compose merges override files: top-level `secrets` merge by key, and `services.<svc>.build` merges deeply
  (`build.secrets` sequences are merged). A service that lists a build secret makes `docker compose` validate that the
  top-level secret exists, also for `up --no-build`.
- `docker build --secret id=NAME,env=VAR` is the plain-CLI equivalent. It is not needed here because no path uses a
  bare `docker build` with build settings.
- BuildKit records the `RUN --mount=...` instruction text (with the id) in the image history and build history, never
  the secret content. This is the property the card needs.
- The minimum Compose version that accepts `environment:` as a secret source could not be confirmed from the release
  notes. **Use a functional probe instead of a version constant**: `docker compose … config -q` with the secrets file
  fails on a Compose whose schema does not know the key, and `docker buildx version` proves BuildKit is there.

## Options

### Model shape

| | A. New key `mounts` on `ServiceBuild` | B. Third member of the `args` union (`{name, secret, mount: true}`) |
|---|---|---|
| Existing code paths | untouched: every `args` consumer (overrideWriter, argsShown, serverArgFeed, earlierSshBuild*, reservedNameIssues, web buildOf) keeps reading only args | every `args` consumer must filter out mounts; one missed filter turns a mount into a `--build-arg` (the exact leak the card forbids) |
| Byte-for-byte for old setups | trivially (the key is absent) | yes, but needs care in each consumer |
| `args` "never empty" rule | a build with only mounts is `{ mounts: [...] }` | `args` would hold mounts, which is confusing |
| UI | one row list in the form; `buildOf` splits by kind | one row list |

**Choose A.** The leak risk of B is the main reason.

### Value supply per path

| Path | Environment source | Temp file |
|---|---|---|
| This computer | the value is already in the script env under the secret's name. `export AOM_BA_M<k>=…` and compose reads it, so no file and no argv | a file under `$WORK` (0600, removed by the trap). Works, but it is a value on disk |
| Server, built here | same | same |
| Server, built on the server | the value already arrives on stdin and is exported (GWP-194), so the same `read -d ''` loop with one more name | an extra `printf > file` on the server, plus a cleanup trap. It exists only to satisfy older Compose |

**Choose the environment source on all three paths.** It has no files at all, it is the same mechanism and process-env
exposure as today's secret build arguments (readable only by the same user or root via `/proc/<pid>/environ`), and on the
server it is just one more name in the existing GWP-194 feed. When the target's Compose does not accept it, the probe fails
with a clear message (no fallback to a build argument, per the card).

## Recommendation and design

### 1. Model (`packages/shared/src/delivery/setup.ts`)

```ts
/** A BuildKit secret id (the `id=` of `RUN --mount=type=secret`, and the key under compose `secrets:`). */
export const BuildSecretIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'a secret mount name has letters, digits and . _ - and starts with a letter or digit');

/** A BuildKit secret mount: the value of a deploy secret, given to the build as a secret, never as a build argument. */
export const BuildMountSchema = z
  .object({
    id: BuildSecretIdSchema,
    secret: z.string().regex(SECRET_NAME, 'a secret name is UPPER_SNAKE_CASE'),
  })
  .strict();
export type BuildMount = z.infer<typeof BuildMountSchema>;

export const ServiceBuildSchema = z
  .object({
    args: z.array(BuildArgSchema).min(1).max(30).optional(),
    target: BuildTargetSchema.optional(),
    /** Secret mounts (`RUN --mount=type=secret,id=<id>`). Absent: none; never an empty list. */
    mounts: z.array(BuildMountSchema).min(1).max(20).optional(),
  })
  .strict();
```

The id regex excludes `,` `=` `/` and spaces, so it is safe in `id=…`, as a YAML key (it is always written quoted) and as
a file name under `/run/secrets`.

Helpers next to `buildSecretNames`:

```ts
const allBuilds = (env) => [env.app.build, ...(env.app.alsoRebuild ?? []).map((x) => x.build)];
export const hasBuildMounts = (env: Pick<SetupEnv, 'app'>): boolean => allBuilds(env).some((b) => !!b?.mounts);

/** The secret mount ids of the environment, in order, without repeats (one compose secret per id). */
export function buildMountIds(env: Pick<SetupEnv, 'app'>): Array<{ id: string; secret: string }> { … first occurrence wins … }

export function buildSecretNames(env) {
  // args' secrets first (unchanged order), then the mounts' secrets not already listed
}
```

Appending the mount secrets **after** the arg secrets keeps `secretsOf` and so `recipe.yaml` identical for setups without
mounts.

`validateBuildShape` (schema-level, next to the existing duplicate-arg check) adds, per service:
- a duplicate mount id: `The secret mount NPM_TOKEN of "app" is listed twice.`
- an id that is also a build argument name of the same service: `NPM_TOKEN of "app" is both a build argument and a secret mount: a build argument is kept in the image history, so give it one kind only.`
- the same id in two services with different secrets, across the environment: `The secret mount NPM_TOKEN reads UAT_NPM in "app" but PROD_NPM in "worker": one name, one secret.` (one compose secret per id).

`hasBuildSettings` stays `!!env.app.build || !!env.app.alsoRebuild` (a mounts-only build is a non-empty `build`).

### 2. Validation (`setup-compile.ts` `reservedNameIssues`)

In the same loop as the args, for each `x` of `b.build?.mounts ?? []`:
- `reservedBuildArgReason(x.id)` gives `the secret mount ${id} of "svc" cannot be used: … Rename it.` (the id is not an env
  variable, but the card asks for the same rule and nothing legitimate is lost);
- `reservedBuildArgReason(x.secret)` gives `the secret mount ${id} of "svc" reads the secret ${secret}, which cannot be used: … Rename the secret.`

Because `buildSecretNames` now includes mount secrets, the `fromArgs` set already keeps them out of the generic
"the secret X cannot be used" line (no double report).

### 3. Private variable names

```ts
/** The private variable that carries the value of one secret mount (k = 1-based index in buildMountIds). */
const bmVar = (k: number) => `AOM_BA_M${k}`;
```

It sits inside the reserved `AOM_BA_` prefix and cannot equal a `baVar` (`AOM_BA_<digit>…`). It is per **id across the
environment**, so the local override (all services in one file) has one top-level secret per id.

### 4. Compile: this computer and "built here" (`write_build_override` users)

Keep `overrideWriter` byte-identical when there are no mounts. When `hasBuildMounts(env)`, emit a **second** function right
after it:

```sh
# secret mounts: compose reads each value from the environment (secrets: environment), never from a file or a command line;
# this file is only given to the build, so the running app never sees these secrets
write_build_secrets() {
  export AOM_BA_M1="${UAT_NPM_TOKEN:-}"
  {
    printf 'services:\n'
    printf '  %s:\n    build:\n      secrets:\n' "$SERVICE"
    printf '        - "%s"\n' 'NPM_TOKEN'
    printf 'secrets:\n'
    printf '  "%s":\n    environment: "%s"\n' 'NPM_TOKEN' 'AOM_BA_M1'
  } > "$1"
}
```

(Write it with `sh`/`shq` like `overrideWriter`. Emit one `services` block per unit that has mounts.)

Why a separate file: `composeUpCustom` reuses `$OVERRIDE` for `up -d --no-build`. If the top-level secret were in
`$OVERRIDE`, a running service whose own compose file uses a runtime secret with the same key would get the build value.
And a `build.secrets` entry without its top-level secret makes compose refuse `up`. So the secrets file is passed **only
to the build commands**:

- `composeUpCustom`, `composeRunCustom` (`else` branch, after `write_build_override "$OVERRIDE"`):
  ```sh
  SECRETS="$WORK/build-secrets.yml"
  write_build_secrets "$SECRETS"
  docker buildx version >/dev/null 2>&1 || die "step N: the secret mounts need BuildKit (docker buildx) on this computer; nothing was changed"
  dc -f "$OVERRIDE" -f "$SECRETS" config -q >/dev/null 2>&1 || die "step N: this docker compose cannot pass secret mounts (it needs build secrets with an environment source; update Docker Compose); nothing was changed"
  DOCKER_BUILDKIT=1 dc -f "$OVERRIDE" -f "$SECRETS" build "$SERVICE" </dev/null || die …   # unchanged message
  ```
  `up` keeps `dc -f "$OVERRIDE" up …`, unchanged.
- `sshBuildUnit` (ssh "built here", single and many): inside the subshell,
  `write_build_secrets "$BUILD_DIR/secrets.yml"`, the same two checks, and
  `DOCKER_BUILDKIT=1 docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" -f "$BUILD_DIR/secrets.yml" build "$SVC"`.
  `$BUILD_DIR` is already removed by the subshell's trap. The file holds only names.
- `sshScript` already emits `overrideWriter` for these cases, so emit `write_build_secrets` beside it under the same
  condition plus `hasBuildMounts`.
- All of the above is behind `hasBuildMounts(env)` (or per unit, `u.build?.mounts`), so a setup without mounts produces
  exactly today's text. Every new line must be inside such a condition.
- `DOCKER_BUILDKIT=1` is set by the script itself for the one command (the `DOCKER_` prefix is reserved for user names,
  not for the generator).
- The `config -q` output goes to `/dev/null`. It prints the variable *name*, not the value, but nothing is shown anyway.

### 5. Compile: build on the server (GWP-194 channel)

- `serverArgFeed(u)`: `values` = arg values then, for each `m` of `u.build?.mounts ?? []`, `sh\`"@{${m.secret}:-}"\``;
  `names` = arg `baVar`s then `bmVar(k)` of each mount's id. It is the same NUL stream, the same `builtin printf`, the
  same `read -r -d ''` loop and `exec </dev/null`. No new transport.
- `serverArgFeeds(env)`: `fed` = units with `args?.length || mounts?.length`; the comment line can say "build argument and
  secret mount values". Only change the comment text when mounts exist, or keep the text as is (it is still true).
- `sshBuildServerUnitArgs`: `fed` already follows `f.names.length`. When `b?.mounts`, append to the `build.yml` block
  (only this build uses `build.yml`; the switch uses `write_override` separately):
  ```sh
  printf '      secrets:\n'
  printf '        - "%s"\n' 'NPM_TOKEN'
  ```
  and after the service block:
  ```sh
  printf 'secrets:\n'
  printf '  "%s":\n    environment: "%s"\n' 'NPM_TOKEN' 'AOM_BA_M1'
  ```
  followed (before the build) by:
  ```sh
  docker buildx version >/dev/null 2>&1 || { echo "AOM: the secret mounts need BuildKit (docker buildx) on the server; nothing was built" >&2; exit 62; }
  dc "${pa[@]}" -f "$tmpd/build.yml" config -q >/dev/null 2>&1 || { echo "AOM: docker compose on the server cannot pass secret mounts (it needs build secrets with an environment source); nothing was built" >&2; exit 63; }
  DOCKER_BUILDKIT=1 dc "${pa[@]}" -f "$tmpd/build.yml" build "$svc" </dev/null
  ```
  The value is only in the remote bash's environment and its children (as for args today). `build.yml` holds only names,
  sits in the existing `umask 077` `mktemp -d` folder and is removed by the existing `EXIT` trap, also on HUP, TERM and
  INT, and on failure. No secret file exists on the server at any time, so "temp file removed after success and failure"
  holds trivially.
- The dry run still sends nothing (`sshBuildServerUnit` plain check), as today.

### 6. Secret checks, dry-run text, preview lines

- `secretChecks(u, stepNo)`: also, for each mount, `[ -n "${SECRET:-}" ] || die 'step N, service S: the secret mount ID needs the secret SECRET, which is not set on this computer; nothing was changed'`.
  This runs before anything is built, in all the places that call it today.
- `BuildCommandLine` gets an optional `mounts?: Array<{ id: string; secret: string; dockerfileLine: string }>`, **set
  only when non-empty**. `commandText` appends `; secret mounts NPM_TOKEN (from secret UAT_NPM_TOKEN)` **only when there
  are mounts**, so `text` (which goes into `would '…'` lines of the script) is unchanged for old setups.
- `BuildCommandLineSchema` (`packages/shared/src/setup/deploy-api.ts`) gets the same optional `mounts` array.
- For the `command` string of the preview, add ` -f <build secrets>` only when mounts exist.

### 7. Dockerfile line and the BuildKit requirement (preview)

A shared helper produces the per-mount line:

```ts
export const dockerfileMountLine = (id: string) =>
  `RUN --mount=type=secret,id=${id} <your command, which reads the value from /run/secrets/${id}>`;
```

No `required=true`: a post-merge check build (and a local `docker build` by a developer) then still works without the
secret. The user can add it.

`apps/web/src/components/environments/EnvReview.tsx`: under the existing "Build command" block, when any line of the
environment has `mounts`, show a block (`data-testid="build-secret-mounts"`):

> **Your Dockerfile.** Each secret mount reaches the build only as a BuildKit secret. Add this line where the value is
> needed (we do not change your Dockerfile): `RUN --mount=type=secret,id=NPM_TOKEN …`. This needs BuildKit, which current
> Docker uses by default (`docker buildx`; older Docker needs `DOCKER_BUILDKIT=1`) and Docker Compose with build secrets.
> Without them the update stops before anything is changed. The value is not stored in the image or its history. Start
> the Dockerfile with `# syntax=docker/dockerfile:1` if your Docker is older than 23.

`apps/server/src/delivery/setup.ts` `previewSetup`: no new field is needed (the lines carry `mounts`). Extend the
`secret_not_set` lint so its wording fits a mount secret too (`a build setting uses the secret X`). It already
iterates `buildSecretNames`, which now includes mount secrets.

### 8. earlierScriptsOf

Add `if (hasBuildMounts(env)) return [];` before the `exportedBuildArgs` variant: mounts never existed in an earlier
script, and `earlierSshBuildCustom` knows nothing of them.

### 9. UI (`apps/web/src/components/environments/answers.ts`, `BuildSettings.tsx`)

- `BuildArgAnswer.kind`: `'text' | 'secret' | 'mount'`.
- `buildOf`: rows with kind `mount` become `mounts: [{ id: name, secret: value }]`; the others stay `args`. Set each key
  only when non-empty. `buildAnswersOf`: args rows, then mount rows (`kind: 'mount'`). Reopening shows the same kind and
  name; the order is args first.
- `BuildEditor` Kind select options:
  - `text`: "Text"
  - `secret`: "Secret, build argument (visible in image history)"
  - `mount`: "Secret mount (not stored in the image)"
- The name field validates with `BuildSecretIdSchema` for `mount` and `BuildArgNameSchema` otherwise. It shows
  `reservedError`, plus a duplicate error when the same name is in another row of the same editor ("used twice" /
  "both a build argument and a secret mount"). The value field for `mount` behaves like `secret` (UPPER_SNAKE_CASE +
  reserved).
- Under a row of kind `secret`, a short warning (`data-testid="${testId}-arg-secret-warning"`): "Docker keeps build
  argument values in the image history and the BuildKit build history. For a value that must stay secret from anyone who
  can read the image, choose Secret mount."
- When any row is `mount`, a hint: "Use it in your Dockerfile as `RUN --mount=type=secret,id=<name> …`; the value is at
  /run/secrets/<name> during that step only. Needs BuildKit (the default on current Docker)."
- Rename the add button only if needed. "Add a build argument" can stay, or become "Add a build argument or secret".

### 10. Docs

`docs/USER-GUIDE.md` §Build settings (around lines 1672–1698): describe the new kind, the Dockerfile line, the BuildKit
and Compose requirement, the failure messages, and that the post-merge image check builds without the secret. Replace the
"use it only in an earlier stage" advice with a pointer to Secret mount.

## Files to change

| File | Change |
|---|---|
| `packages/shared/src/delivery/setup.ts` | `BuildSecretIdSchema`, `BuildMountSchema`, `ServiceBuild.mounts`, `hasBuildMounts`, `buildMountIds`, `buildSecretNames` (append), `validateBuildShape` (dup / cross-kind / one id one secret) |
| `packages/shared/src/delivery/setup-compile.ts` | `bmVar`, `write_build_secrets` writer, `secretChecks`, `composeUpCustom`, `composeRunCustom`, `sshBuildUnit`, `sshScript` (emit writer), `serverArgFeed(s)`, `sshBuildServerUnitArgs`, `BuildCommandLine.mounts`, `commandText`, `buildCommandLines`, `reservedNameIssues`, `earlierScriptsOf`, `dockerfileMountLine` |
| `packages/shared/src/setup/deploy-api.ts` | optional `mounts` on `BuildCommandLineSchema` |
| `packages/shared/src/index.ts` (or the delivery barrel) | export the new schema and helpers |
| `apps/server/src/delivery/setup.ts` | `secret_not_set` wording |
| `apps/web/src/components/environments/answers.ts`, `BuildSettings.tsx`, `EnvReview.tsx` | kind `mount`, warning, hint, preview block |
| `docs/USER-GUIDE.md` | section above |
| `apps/runner/**` | **no change** (secrets resolution and redaction already follow `secretsOf`; `post-merge-images.ts` is out of scope, see Findings) |

## Risks

- **Compose merge with the user's own top-level secret of the same key** (this computer and build on the server merge
  with the user's compose file). If their file declares `secrets: NPM_TOKEN: file: …`, the merged entry can end up with
  two sources and compose refuses it. The `config -q` probe then fails with the Compose message. Make the probe's
  message mention it: "…or your compose file already declares a secret called NPM_TOKEN: rename the secret mount". It
  fails clearly; it never silently changes their runtime secret, because the secrets file is never given to `up`.
- **Compose with bake** (`COMPOSE_BAKE`, newer Compose delegates builds to `buildx bake`): environment-source secrets are
  passed through as `env=` and bake inherits the env. The integration test confirms it.
- **Process environment** exposure is the same as for today's secret build arguments (same user or root only).
- **Overlap with GWP-217/GWP-218** (ssh several services) in `setup-compile.ts` and `setup.ts`. These are different
  functions, but `sshStepMany`/`sshBuildUnit`/`serverArgFeeds` are near their changes. Whichever lands second merges
  main first and re-runs the snapshot tests.
- **Byte-for-byte** is the main regression risk: every new line must be behind a mounts condition, and the existing
  compile snapshot tests must pass unchanged.

## Acceptance criteria and the design

| AC | Design |
|---|---|
| Add a Secret mount in Build settings, save, reopen with the same kind and name | §9 `kind: 'mount'`, `buildOf`/`buildAnswersOf` into `build.mounts` |
| Local compose override: top-level secret NAME with environment source, listed under build.secrets, no build-arg or args entry | §4 `write_build_secrets` (separate file, top-level `"NAME": environment: "AOM_BA_M1"`, `build.secrets: ["NAME"]`); mounts never enter `args` (model A) |
| Runner local build passes it as a BuildKit secret; value in no argv, shown command or log; failure output redacted | §4 `sshBuildUnit` (step `build_image_local`, run by the runner): compose build secret (env source) = `--secret id=NAME,env=AOM_BA_M1`; the value is only in env; redaction through `secretsOf` → `exec.ts registerSecret`. `post-merge-images.ts` is not a delivery path (Findings) |
| Build on server via the GWP-194 stdin channel, nothing in the remote command line, unit args or kept temp files; temp file removed on success and failure | §5: same NUL feed, `read -d ''`, env source; `build.yml` holds names only, in the private folder removed by the existing trap; no secret file exists |
| Fixture `RUN --mount=type=secret,id=NAME` writing a hash builds on each path; the value is not in `docker history --no-trunc` or the build history | BuildKit secret semantics; tester integration (below) |
| Preview shows the RUN line and the BuildKit requirement | §6 `BuildCommandLine.mounts[].dockerfileLine`, §7 EnvReview block |
| Reserved, duplicate, cross-kind or invalid id rejected in the preview and the UI | `BuildSecretIdSchema`, §1 `validateBuildShape`, §2 `reservedNameIssues` (preview issues); §9 field errors |
| The secret build-arg option shows the image-history warning and suggests Secret mount | §9 warning under kind `secret` + option label |
| No-mount setup compiles byte-for-byte as before, not "edited by hand"; secret build args still work on all three paths | everything behind `hasBuildMounts` / `u.build?.mounts`; `buildSecretNames` appends; `earlierScriptsOf` guard; existing snapshot tests unchanged |

## Tests

Unit, `packages/shared` (extend `test/setup-build-settings.test.ts` and `test/setup-ssh-build-args.test.ts`; both
exist):
- One mount `NPM_TOKEN` ← `UAT_NPM_TOKEN` per path (this computer compose_up_local + compose_run; ssh built here, single
  and many; ssh built on the server, single and many). Assert: `write_build_secrets` / `build.yml` contain `"NPM_TOKEN"`,
  `environment: "AOM_BA_M1"` and `build.secrets`; no `--build-arg NPM_TOKEN`, no `args:` line for it; the build command
  has `-f …secrets…`; the `up` command has no secrets file; a sentinel value placed in a fake env never appears in the
  script (the script holds only names anyway); the server feed prints the mount value after the arg values, and the
  remote `for v in` list includes `AOM_BA_M1`; the buildx and `config -q` checks are present.
- Validation: reserved id and secret, duplicate id, id = arg name, the same id with two secrets across services, invalid
  id (`a,b`, `-x`, empty).
- Snapshot / equality: each existing fixture without mounts compiles to exactly the same files and hash as on the base
  commit; `earlierScriptsOf` unchanged; recipe `secrets` order unchanged.
- `buildCommandLines`: `mounts` present only with mounts; `text` unchanged without.

Unit, `apps/web`: `buildOf`/`buildAnswersOf` round trip with kind `mount`; BuildEditor shows the warning for kind
`secret` and the mount hint; duplicate or cross-kind name error.

Unit, `apps/runner`: none needed for this design (no runner code change). Optionally, a test that `secretsFor` registers
a mount secret's value (it does, through the recipe `secrets` list).

Integration (for the tester; needs Docker + BuildKit, and an ssh target): a fixture Dockerfile
`RUN --mount=type=secret,id=NPM_TOKEN sha256sum /run/secrets/NPM_TOKEN > /hash`, built through the generated script for
this computer, ssh built here, and ssh built on the server, with a known value. Check: the hash matches;
`docker history --no-trunc` and `docker buildx history` (where available) and the deploy log do not contain the value;
on the server, `ps` during the build and the folder after success and after a forced failure hold no value and no
leftover folder. Regression: existing secret build args on all three paths.
