# Server (ssh) environments: ship, switch and roll back several rebuilt compose services

Backlog item: 9558d0da-a52f-4ef9-82b3-1b7e1745529f (follow-up to GWP-95, section D of
`docs/investigations/GWP-95-n14a-test-site-from-the-environments-page-build-ar.md`).

## The question

Local (this computer) environments can rebuild several compose services (`app.alsoRebuild`) since GWP-95. Server (ssh)
environments are limited to the app service: the setup validation refuses `alsoRebuild` on ssh, the web editor hides
it, and the ssh script compiler handles one image only. How do we bring ssh to the same level, building every image
here or on the server, recording what each service ran, switching all of them in one deploy and putting all of them
back on any failure, without changing single-service or local output?

## Findings

### Where the limit sits today

| Place | What limits ssh to one service |
| --- | --- |
| `packages/shared/src/delivery/setup.ts` `validateBuildShape` (line ~738) | `hosting === 'ssh' && a.alsoRebuild` gives "Rebuilding more than one part is available for apps on this computer, not yet on a server." |
| `apps/web/src/components/environments/answers.ts` `withBuildSettings` (line ~557) | `...(extra.length && a.hosting !== 'ssh' ? { alsoRebuild: extra } : {})` drops the extras for ssh. |
| `apps/web/src/components/environments/BuildSettings.tsx` (line ~225) | `{!server && others.length > 0 && ( ... also-rebuild ...)}` hides the checkboxes for ssh. |
| `packages/shared/src/delivery/setup-compile.ts` `sshScript` (1020) | Only `SERVICE`, `IMAGE`, `TAG`; `overrideWriter([buildUnits(env)[0]])`. |
| `sshBuildCustom` (1327) | Builds `"$SERVICE"` only. |
| `sshStep` (1114): `build_image_local`, `ship_image_ssh`, `write_override`, `build_image_server`, `compose_up_remote`, `compose_run` | One `$TAG`, one `$SERVICE`. |
| `remoteState` (875) | Reads the running image of `$SERVICE` only. |
| `sshFunctions` (928): `write_override`, `rollback_override`, `compose_up_remote` | Write/restart one service. |
| `sshGuard` (1077), `sshTail` (1353) | One `PREVIOUS`, one rollback. |
| `buildCommandLines` (302) | The ssh branch returns one line (the app). |
| `describeSetupStep` in `setup.ts` | ssh steps name only the app. |

### What does not need to change

- **Release rollback (Environments page).** `requestRollback` (`apps/server/src/delivery/environments.ts:1147`) starts
  an ordinary deploy run of the chosen release's commit with the current deploy script. The script then computes
  `TAG_n = IMAGE_n:<short of that commit>` for every service. Images that are still here or on the server are skipped
  (`docker image inspect`), the rest are rebuilt from that commit's checkout, and every service is switched. So once the
  script handles several services, a release rollback restores all of them. `RollbackSheet.tsx` and `useRollback`
  (`apps/web/src/api/queries/releases.ts`) work per release/commit and know nothing about services: no change. The
  runner (`exec.ts`, `move.ts`, `deploy-keys.ts`) needs no change either.
- **Failure summary.** The runner already reports `the script exited with N: <last "AOM: " line>`
  (`apps/runner/src/delivery/exec.ts:392`, `lastAom`). A `die` that names the service is enough for "the deploy fails
  naming the failing service", as long as that line stays the last `AOM:` line (see section 3.9).
- **Preview.** `previewSetup` (`apps/server/src/delivery/setup.ts:503`) fills `buildCommands` from `buildCommandLines`,
  and `EnvReview.tsx` prints one line per entry. Once `buildCommandLines` returns one line per service for ssh, the
  preview shows every service. `buildSettingsLint` (same file, line 557) already checks every `alsoRebuild` service
  against the probe report for any hosting.
- **Connection handling.** `sshHelpers` (`rsh`, `remote`, `SSH_OPTS`, the host check), `lockBlock`, and the deploy keys
  stay exactly as they are. Every new server action is one more `remote ... <<'AOM_REMOTE'` call, the same shape as
  today. Nothing runs on the server after the script ends.
- **`setup-compile-direct.ts` `localRemote` / `sshPut`.** These belong to apps that run without Docker. They are not
  used here: the image copy is `ship_image_ssh` (`docker save | gzip | rsh 'gunzip | docker load'`).

### Facts that shape the design

1. **Byte-identical single-service output.** The ssh golden files (`packages/shared/test/fixtures/setup/methods/*.sh`,
   `production.sh`, `compile-snapshot-*.json`) must not change. Rule (the same one GWP-95 used): put all new code behind
   `const many = env.hosting === 'ssh' && !!env.app.alsoRebuild` and branch at the top of each function. Lines that both
   paths share stay untouched.
2. **How the server is switched.** Two mechanisms exist: `set_image_var` (one `.env` line, `app.imageVar`) and
   `write_override` (`docker-compose.guildwise.yml` next to the compose file, which names the image). `AlsoRebuild` has no
   `imageVar` of its own, and the web editor fills `imageVar` automatically when the probe finds an `*IMAGE*` key in the
   server's `.env` (`imageVarOf`, `answers.ts:375`).
3. **ssh "build here" uses an override-only compose project** (`docker compose -p guildwise-build -f <override> build`),
   because the compose file is on the server. Its context is the approved version and its Dockerfile is the default one
   at the root, with the target and arguments from the build settings. That already holds for the app and is the same
   for the extras (a worker built from another stage of the same Dockerfile is the usual case: Guildwise-Cloud's
   `video-worker`).
4. **"Build on the server" merges with the real compose file** (`dc -f <file> -f build.yml build svc`, where only the
   context is overridden), so each service's own `dockerfile`/`target` from the compose file still applies.
5. **Build settings on build-on-server are refused today** (any `app.build`), because a value would travel in the ssh
   argv. GWP-194 (blocked on this card) adds the stdin channel and relaxes that rule. This card keeps the refusal and
   extends it to `alsoRebuild[].build`.
6. **The health check is one site-level check** (`HEALTH_URL`). There is no per-service health check in the model. To name
   *which* service failed to start or is unhealthy, the script has to look at each container (state, exit code, Docker
   `HEALTHCHECK` status, and the image it runs).
7. **The fake docker / fake ssh harness already exists:** `apps/runner/test/generated-methods.test.ts` with
   `apps/runner/test/fixtures/fake-flow-docker.sh` and `fake-ssh.sh` runs compiled ssh scripts for real against two state
   folders (this computer and the server). Its `compose up` handles only the **last** service argument, and its `inspect`
   knows only the label and image formats. The builder has to extend it, additively: `e2e/tests/deploy-setup-journey.spec.ts`
   and `e2e/video/seed-deploy.ts` use the same fake.

## Options compared

### A. How several services are switched on the server

| Option | Atomic switch | Fits `imageVar` setups | Complexity | Notes |
| --- | --- | --- | --- | --- |
| **A1. Override file for all services** (several services on ssh require override mode; `imageVar` is not used) | Yes: one file, one `mv`, names every image | No: the editor drops `imageVar` when extras are ticked (hint shown) | Low: reuses `write_override`, `remove_override`, `OVERRIDE_BEFORE` and the `guildwise_override` origin check | The `.env` line keeps the old value. The override wins (same as today's override mode). |
| A2. App via `.env`, extras via the override file | Two files | Yes | Medium-high: origin check, `compose_up_remote` and rollback all get a third mode | Going back to one service later trips the origin check (the app was started with the override). |
| A3. Per-service `imageVar` (schema `AlsoRebuild.imageVar`) | One `.env` written once | Yes, if the user adds a variable per service to the compose file | Medium: schema, editor, probe, awk for several keys | The compose file needs `${VAR}` for every extra service. Few stacks have that. |

**Choice: A1.** It gives the strongest all-or-nothing guarantee (one atomic file names every image) and reuses tested
code. In practice nothing is lost: the override file overrides `image:` whatever the compose file or `.env` says.
Per-service `.env` variables (A3) are a possible follow-up (backlog suggestion).

### B. Registry method with several services

Pushing and pulling several images is a small loop, but no acceptance criterion covers it and it adds a third test
matrix. **Choice: refuse it for now** with a plain message ("Rebuilding several parts on a server works with Build here
and copy it, or Build it on the server; not yet with a registry."). Follow-up on the backlog.

Update: the registry method with several services is designed in
`docs/investigations/GWP-217-server-ssh-environments-several-rebuilt-compose-se.md` (every image pushed, every image pulled
before the switch, then the same override switch and rollback as here).

### C. How a start/health failure names the service

| Option | Names the service | Cost |
| --- | --- | --- |
| Site health only (as today) | No (the message lists all restarted services) | None |
| **Per-service container check on the server after `up`** (one bounded `remote` call that waits for every container to run the new image and not be unhealthy) | Yes | One remote function |
| Start the services one by one | Yes, but not "all switched together" | Breaks requirement 2 |

**Choice:** the container check, then the existing site health check. Multi-service path only.

## Recommendation and design

### 1. Data model and validation (`packages/shared/src/delivery/setup.ts`)

No schema change. `AlsoRebuildSchema` and `SetupAppSchema` stay as they are.

`validateBuildShape`, ssh block, replaces the blanket refusal with:

```ts
if (e.hosting === 'ssh') {
  const method = updateMethodOf(e);
  const extraBuild = (a.alsoRebuild ?? []).some((x) => !!x.build);
  if (a.alsoRebuild) {
    if (method === 'registry')
      out.push('Rebuilding several parts on a server works with Build here and copy it, or Build it on the server; not yet with a registry.');
    if (a.imageVar)
      out.push(`Several parts on a server are switched together in ${OVERRIDE_NAME_TEXT} next to your compose file, so the settings line ${a.imageVar} is not used: remove it from the setup, or rebuild only the app.`);
  }
  if ((a.build || extraBuild) && !e.steps.some((s) => s.kind === 'build_image_local'))
    out.push(method === 'build_on_server'
      ? 'Build settings on a server need the image to be built on this computer (a secret cannot be sent to the server safely): build here, or remove the build settings.'
      : 'Build settings need a step that builds the image on this computer.');
}
```

(`OVERRIDE_NAME` lives in `setup-compile.ts`, which imports `setup.ts`. Use the literal `docker-compose.guildwise.yml` in
the message, as `describeSetupStep` already does, to avoid an import cycle.)

Keep the existing first-adopter messages unchanged for single-service setups (the wording of the build-settings message
is the same; only the condition widens).

`describeSetupStep`: when `env.hosting === 'ssh' && env.app.alsoRebuild`, these steps name every service
(`"app", "worker"`): `build_image_local` ("Build app, worker from the approved version on this computer, each as its own
image. If a build fails, nothing is switched."), `ship_image_ssh` ("Copy each new image to the server (skipped if it is
already there)"), `write_override` (name every service; mention that every service goes back together),
`build_image_server` ("The server builds app, worker from those files"), `compose_up_remote` ("Restart only app, worker
on the server, together (nothing else is stopped). If one of them does not start or is unhealthy, all of them go back").
Single-service text stays the same. `describeSetupStep` needs `hosting` already in its `Pick`.

### 2. Script compiler (`packages/shared/src/delivery/setup-compile.ts`)

A predicate at the top: `const sshMany = (env: SetupEnv) => env.hosting === 'ssh' && !!env.app.alsoRebuild;`. Every ssh
function below keeps its current body for `!sshMany(env)`. Validation guarantees for `sshMany`: method is `ship` or
`build_on_server`, no `imageVar` (so `usesOverride(env)` is true, and the switch step is `write_override`), no registry
prefix on tags, and no build settings with build-on-server.

Use `buildUnits(env)` everywhere for the per-service variables (`SERVICE_n`, `IMAGE_n`, `TAG_n`, `PREVIOUS_n`). Add one
field `run: string` (`RUNNING_n`, `RUNNING_IMAGE` for n=1) only if handy. Do not rename anything that the single path
emits.

#### 2.1 `sshScript` (variables and checks)

```bash
SERVICE='app'
IMAGE='acme-app'
SERVICE_2='worker'
IMAGE_2='acme-app-worker'
...
# after commitChecks():
TAG_2="$IMAGE_2:$SHORT"
```

- Multi path only, right after `commonFunctions()`: replace `die` so the reason survives the rollback output (see 3.9):
  `die() { FAIL_MSG="$*"; printf 'AOM: %s\n' "$*" >&2; exit 1; }` and `FAIL_MSG=""`.
- `overrideWriter(buildUnits(env))` (all units) when `sshMany && method === 'ship'`. With build-on-server there are no
  build settings, so there is no writer.
- "Already deployed" (multi):
  `if [ "$RUNNING_IMAGE" = "$TAG" ] && [ "$RUNNING_2" = "$TAG_2" ] ... && healthy; then`.

#### 2.2 `remoteState` (multi)

Pass the extra services as trailing arguments after the existing ones. On the server:

```sh
shift <4|5>          # after dir file var svc [proj]
i=2
for s in "$@"; do
  { dc ${proj:+-p "$proj"} -f "$file" --profile '*' config --services 2>/dev/null || dc ... config --services; } \
    | grep -x -- "$s" >/dev/null || { echo "AOM: the compose file has no service called $s" >&2; exit 25; }
  rid=$(cd "$dir" && dc ... ps -q "$s" 2>/dev/null | head -n 1) || rid=
  rimg=; [ -z "$rid" ] || rimg=$(docker inspect --format '{{.Config.Image}}' "$rid" 2>/dev/null) || rimg=
  printf 'running_%s=%s\n' "$i" "$rimg"
  i=$((i + 1))
done
```

The `remote` script must not have `set -e` traps that swallow the `exit 25`. Today `remoteState` uses `set -eu`, so
`|| ...` is needed on every command that can fail. Locally, per unit:

```bash
RUNNING_2="$(printf '%s\n' "$STATE" | sed -n 's/^running_2=//p' | head -n 1)"
case "$RUNNING_2" in *[!A-Za-z0-9._/:@-]*) RUNNING_2="" ;; esac
say "server runs ($SERVICE_2): ${RUNNING_2:-nothing}"
```

The origin check stays on the app container only (as local multi does).

#### 2.3 `sshFunctions` (multi additions; the single functions stay as they are)

- `write_override_many SERVICE TAG [SERVICE TAG]...`: one remote call writes the override with every pair (tmp + `mv`,
  the same header comment, the same `.bak-before-$short` copy of an existing file):

  ```sh
  set -eu
  dir=$1; short=$2; shift 2
  ov="$dir/docker-compose.guildwise.yml"; tmp="$ov.aom-tmp.$$"
  trap 'rm -f -- "$tmp"' EXIT
  if [ -f "$ov" ] && [ ! -e "$ov.bak-before-$short" ]; then cp -p -- "$ov" "$ov.bak-before-$short"; fi
  { printf '# Written by Guildwise. It names the version that runs; your own compose file is not changed.\nservices:\n'
    while [ "$#" -ge 2 ]; do printf '  %s:\n    image: "%s"\n' "$1" "$2"; shift 2; done; } > "$tmp"
  mv -- "$tmp" "$ov"
  ```
- `rollback_override_many PAIRS...`: `if [ "${OVERRIDE_BEFORE:-0}" = 1 ]; then write_override_many "$@"; else remove_override; fi`.
  This mirrors the single path: no override before means the compose file named the images that ran.
- `record_previous SERVICE IMAGE ...`: writes `"$APP_DIR/.guildwise-previous-before-$SHORT"` (tmp + `mv`, only when it
  does not exist yet, like the other `-before-$short` copies), one `service=image` line per service (empty when the
  service was not running), with a header comment that says which version was about to be deployed. This is the record
  "on the server" that AC 4 asks for. The ROLLBACK FAILED message points to it.
- `compose_up_remote_many DRY SERVICE...`: like `compose_up_remote`, plus `-f override` when present, then
  `dc "$@" up -d --no-deps --no-build <every service>`. In a dry run: `config -q` and "would restart only ...".
- `wait_services_remote TIMEOUT SERVICE TAG [SERVICE TAG]...`: one bounded remote call. On the server it loops (sleep 3)
  until the deadline. For each service it takes the container (`ps -q`), then
  `docker inspect --format '{{.Config.Image}}|{{.State.Status}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}'`:
  - ok: runs `TAG`, and status `running` with health empty or `healthy`. Also ok: `exited` with code 0 (a one-shot
    service).
  - still waiting: `running` + `starting`, or `restarting`, or `created`.
  - bad at once: no container, another image, `exited` with non-zero, `dead`, or `unhealthy`.

  On success: exit 0. On failure it prints `bad=<service> <reason>` on stdout and exits 61. Timeout 0 means one pass
  (used after a failed `up`).
- `compose_run_remote` (multi only): it takes the tag of the service it runs in (`RUN_TAG`), not always `$TAG`. Either
  add a parameter in the multi variant, or have the step set `RUN_TAG` and the multi variant read it. The single variant
  stays byte-identical.

#### 2.4 `sshGuard` (multi: `sshGuardMany`)

```bash
PREVIOUS="${RUNNING_IMAGE:-$CURRENT_IMAGE}"
PREVIOUS_2="$RUNNING_2"
SWITCHED=0; FINISHED=0
on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$SWITCHED" = 1 ] && [ "$FINISHED" != 1 ]; then
    # env.rollback:
    local BACK=() PAIRS=()
    if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$TAG" ]; then PAIRS+=("$SERVICE" "$PREVIOUS"); BACK+=("$SERVICE")
    else say "there is no previous version of $SERVICE to go back to; it may be running $TAG"; fi
    # ... the same for every unit ...
    if [ "${#BACK[@]}" -gt 0 ]; then
      say "putting the previous versions back: ${BACK[*]}"
      if rollback_override_many "${PAIRS[@]}" && compose_up_remote_many 0 "${BACK[@]}"; then
        if wait_healthy 60; then say "rolled back ${BACK[*]}"; else say "still not healthy after going back"; fi
      else
        say "ROLLBACK FAILED: ${BACK[*]} may still be running the new version. The images they ran before are in $APP_DIR/.guildwise-previous-before-$SHORT; put them back by hand (docker-compose.guildwise.yml in $APP_DIR)."
      fi
      [ -z "$BACKUP_FILE" ] || say "the database was NOT rolled back; the backup made before this update is $BACKUP_FILE"
    fi
    # !env.rollback: say 'automatic rollback is switched off; app, worker may be running the new version'
  fi
  if [ "$rc" -eq 0 ] && [ "$SWITCHED" = 1 ] && [ "$FINISHED" != 1 ]; then rc=1; fi
  [ -z "$FAIL_MSG" ] || printf 'AOM: %s\n' "$FAIL_MSG" >&2
  exit "$rc"
}
trap on_exit EXIT; trap 'exit 143' TERM; trap 'exit 130' INT
```

Use `${PAIRS[@]+"${PAIRS[@]}"}` style guards if bash 3.2 matters (see `ownScriptWrapper`). The scripts already need
bash (arrays, `[[`), so "POSIX sh-safe" from the card means the remote `sh`-style bodies and the quoting. Every value is
`shq` at compile time or a quoted `"$VAR"` at run time.

#### 2.5 `sshStep` (multi variants; the default switch keeps the single code)

Every command gets `|| die` with the step number and the service name, so the failure is named and `set -e` never ends
the script without a reason.

- `build_image_local`: one block per unit:
  ```bash
  if docker image inspect "$TAG_2" >/dev/null 2>&1; then say "image $TAG_2 already exists here"
  elif [ "$DRY_RUN" = 1 ]; then would '<buildCommandLines text for worker>'
  else
    (BUILD_DIR=...; trap ...; write_build_override "$BUILD_DIR/override.yml";
     docker compose -p guildwise-build -f "$BUILD_DIR/override.yml" build "$SERVICE_2" </dev/null) \
      || die 'step 2, service worker: the build failed (target worker); nothing was switched'
  fi
  ```
  The docker/compose checks and `secretChecks(u, stepNo)` for every unit come first, before any build (the same order
  as `composeUpCustom`). Factor `sshBuildCustom(i, env)` into `sshBuildUnit(u, i, env)` and keep the single call
  emitting the same lines (GWP-194 then edits one per-unit function).
- `ship_image_ssh`: one block per unit: inspect on the server, else
  `docker save "$TAG_n" | gzip | rsh 'gunzip | docker load' || die 'step N, service X: could not copy <tag> to the server; nothing was switched'`.
- `ship_source_ssh`: unchanged (one copy of the files serves every service).
- `build_image_server`: one remote call **per unit** (the same body as today with `"$SERVICE_n" "$TAG_n"`), each
  `|| die 'step N, service X: the server could not build it; nothing was switched'`. Keep the body in one helper so
  GWP-194 can add its stdin channel in one place.
- `write_override` (the switch):
  ```bash
  if [ "$DRY_RUN" = 1 ]; then
    would "name $TAG for $SERVICE (now: ${PREVIOUS:-nothing}), $TAG_2 for $SERVICE_2 (now: ${PREVIOUS_2:-nothing}) in $APP_DIR/docker-compose.guildwise.yml"
  else
    record_previous "$SERVICE" "$PREVIOUS" "$SERVICE_2" "$PREVIOUS_2" || die "could not record the running images on the server; nothing was switched"
    SWITCHED=1
    write_override_many "$SERVICE" "$TAG" "$SERVICE_2" "$TAG_2" || die "could not write docker-compose.guildwise.yml on the server"
  fi
  ```
- `compose_up_remote`:
  ```bash
  if [ "$DRY_RUN" = 1 ]; then compose_up_remote_many 1 "$SERVICE" "$SERVICE_2"
  else
    if ! compose_up_remote_many 0 "$SERVICE" "$SERVICE_2"; then
      BAD="$(wait_services_remote 0 "$SERVICE" "$TAG" "$SERVICE_2" "$TAG_2" | sed -n 's/^bad=//p' | head -n 1)" || true
      die "step N: the server could not start ${BAD:-app, worker} on the new version (every part is put back)"
    fi
    BAD="$(wait_services_remote "$HEALTH_TIMEOUT" "$SERVICE" "$TAG" "$SERVICE_2" "$TAG_2" | sed -n 's/^bad=//p' | head -n 1)" \
      || die "step N, service ${BAD%% *}: ${BAD#* } after the restart (every part is put back)"
  fi
  ```
  Clean `BAD` with a character class (`tr -cd 'A-Za-z0-9._ :()/-'`), because it comes from the server.
- `compose_run`: unchanged text, except that `RUN_TAG` is the tag of the unit whose service is `s.service ?? app.service`.

#### 2.6 `sshTail` (multi)

On a site health failure:
`die 'the site did not become healthy after restarting app, worker (every part is put back when it can be)'`. After
`FINISHED=1`, before `done_line`, one line per unit: `say "released: $SERVICE_2 runs $TAG_2"`. This is the deploy report
listing every service with its new image (AC 2). The `AOM-DEPLOY` line stays as it is (`version` = the app's tag).

#### 2.7 `buildCommandLines` (ssh, multi)

- ship: one line per unit:
  `docker compose -p guildwise-build -f <build override> build <service>`, with that unit's target and arguments
  (secrets `****`).
- build-on-server: one line per unit:
  `docker compose -f <composeFile> -f <build override> build <service> (on the server)`, without arguments (they are
  refused).
- single: unchanged.

### 3. Server (`apps/server/src/delivery/setup.ts`)

No code change is expected: `previewSetup` and `buildSettingsLint` are generic. Add one test that previews an ssh setup
with two services and gets `buildCommands[env]` with two lines and no `issues`.

### 4. Web (`apps/web`)

- `BuildSettings.tsx`: show "Also rebuild from the approved version" for ssh too, except with the registry method (there,
  show one muted line: "Rebuilding several parts on a server works with Build here and copy it, or Build it on the
  server."). With ssh and a ticked part, show a hint under the list: "On a server, the new versions of all parts are
  named together in docker-compose.guildwise.yml next to your compose file." Add "the settings line X is no longer
  changed" when `answers.imageVar` is set. The Secret kind stays hidden for build-on-server (`allowSecret`, as today).
- `answers.ts`:
  - `withBuildSettings`: drop the `a.hosting !== 'ssh'` condition. Keep extras off only for ssh + `registry`.
  - `buildEnv`: for ssh with ticked extras (and not registry), do **not** pass `imageVar` to `sshShipEnv`, so the steps
    are `write_override` without `env_backup`. Check that `withBuildSettings` and the `imageVar` decision read the same
    filtered extras list (order of calls in `buildEnv`).
  - `answersFromEnv` already reads `alsoRebuild` back. Keep `imageVar` in the answers, so unticking every extra brings
    back the `.env` method.
- Mocks: `mocks/handlers-deploy-setup.ts` / `mocks/env-store.ts` only if a test needs a two-line ssh preview.

### 5. Runner

No change in `apps/runner/src`. Test harness changes only (section 7).

### 6. Docs (`docs/USER-GUIDE.md`, around lines 1666-1690)

- Line 1670: "Also rebuild from the approved version" is no longer limited to apps on this computer.
- Line 1690: replace "rebuilding several parts on a server are not available yet" with how several parts work on a
  server:
  - Build here and copy it, or Build it on the server; not with a registry.
  - Every image is built and copied first. The images each part ran are written to `.guildwise-previous-before-<version>`
    next to the compose file, and all parts are named together in `docker-compose.guildwise.yml` and restarted together.
  - If one part does not build, copy, start or stay healthy, or the site check fails, every part goes back, and the
    deploy names the part.
  - The settings line (`.env`) is not used for several parts.
  - With Build it on the server, build settings are still not available (unchanged until the secret-safe channel lands).
  - Going back to an earlier release from the Environments page puts every part back.

## Risks

- **Golden drift (main risk).** Any edit to a shared line changes `methods/*.sh` / `production.sh` / the compile
  snapshot. Run `packages/shared` `setup-compile`, `setup-methods`, `setup-build-settings` and `setup-runner-release`
  without `UPDATE_GOLDEN`. Only new golden files may appear.
- **The last `AOM:` line.** During the rollback, remote helpers can print their own `AOM: ...` errors, which would
  replace the reason in the runner's summary. The re-print of `FAIL_MSG` at the end of `on_exit` (multi only) fixes
  this. Test it.
- **Timeouts.** In the worst case the deploy waits `HEALTH_TIMEOUT` for containers, then `HEALTH_TIMEOUT` for the site,
  then 60 s for the rollback. The runner's kill grace for http checks is 180 s (`killGraceSec`). Mention it in the docs.
  The setup's `timeoutSec` must cover N builds plus N copies.
- **`.env` / override transition.** An environment that switches from the `.env` method to several parts keeps a stale
  `.env` value. If it later goes back to one part with `imageVar`, the origin check refuses it ("started from several
  compose files"), because the app was started with the override. This is documented, not fixed here (the user removes
  `docker-compose.guildwise.yml` and restarts once by hand).
- **A part with no previous container** (newly added to the stack) cannot go back. It gets the same message as on this
  computer and is left running. "All-or-nothing" applies to every part that ran before.
- **Fake docker shared with E2E.** The changes to `fake-flow-docker.sh` must be additive: default behaviour unchanged,
  new failure switches only.
- **GWP-194** edits `sshBuildCustom`, `secretChecks`, `buildCommandLines`, `argsShown` and `secretsOf`. It is recorded
  as depending on this card, so this card lands first. Keep the per-unit build helpers (`sshBuildUnit`, the
  build-on-server helper) small, with stable signatures.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| ssh setup with ≥2 services validates, compiles; preview shows every service | 1 (validation), 2.7 (`buildCommandLines`), 3 (preview), 4 (editor) |
| build_image_local: build each here, copy each, start each; report lists each with its image | 2.5 `build_image_local`, `ship_image_ssh`, `compose_up_remote`; 2.6 `released:` lines |
| build-on-server: build each on the server, start each | 2.5 `build_image_server` per unit, `compose_up_remote` |
| previous image of every service recorded on the server before the switch | 2.2 (read per service), 2.3 `record_previous`, 2.5 `write_override` (record before `SWITCHED=1`) |
| any build/copy/start/health failure: every service back on its previous image; deploy fails naming the service | 2.5 (`die` names the service; build/copy fail before the switch), 2.3 `wait_services_remote`, 2.4 `sshGuardMany`, `FAIL_MSG` re-print |
| release rollback restores every service | Findings "What does not need to change" + 2.1 "already deployed" over all units; runner test (e) |
| single service (ssh and local) unchanged | Fact 1, the `sshMany` predicate; golden files unchanged |
| backlog item kept | Header of this report; card text |

## Tests (for the builder)

Unit, `packages/shared` (a new `test/setup-ssh-many.test.ts`, or extend `setup-build-settings.test.ts`):

- Validation: ssh + 1 or 2 extras accepted for `ship` and `build_on_server`. Refused: with `imageVar`, with the registry
  method, and with `build` on an extra with build-on-server (plain messages).
- Compile 1, 2 and 3 units × {ship, build-on-server}: `bash -n` passes. For each unit the script has its build, its copy
  (ship), `record_previous` before `SWITCHED=1`, one `write_override_many` with every pair, one `up -d --no-deps
  --no-build` with every service, `wait_services_remote` with every pair, and an `on_exit` that names every unit. Every
  `# step` block has a dry-run branch. `--no-deps` is on every `up`, and there is no `down`, `rm`, `-v`, `prune`.
- Secret build argument (ship): the value never appears. Only `${NAME}`, `AOM_BA_n_m` and `****` in the dry-run text.
- `buildCommandLines` ssh multi: one line per service, both methods. Single: unchanged.
- `describeSetupStep` multi texts name every service. Single texts are unchanged.
- New golden files `methods/copy-many.sh` and `methods/build-on-server-many.sh`. Every existing golden and the compile
  snapshot are unchanged.

Runner, `apps/runner/test` (a new `generated-methods-many.test.ts` on the same `world()` pattern as
`generated-methods.test.ts`; it is a unit test with fakes, no network):

- Extend `fixtures/fake-flow-docker.sh`, additively:
  - `compose up` and `compose build` act on every service argument (not only the last).
  - `inspect --format` with `State` prints `<image>|running|0|` (or what a failure switch says).
  - New switches in the state folder: `fail-build-<svc>`, `fail-load-<svc>` (makes `load` fail for that image name),
    `exited-<svc>` (the container shows `exited|1`), `unhealthy-<svc>` (health `unhealthy`).
- Cases:
  - (a) ship happy path: both services on their new images, the override names both, the
    `.guildwise-previous-before-<short>` file lists both previous images, and the log has a `released:` line per service.
  - (b) `exited-worker`: both services back on their previous images, the override removed (none before), exit ≠ 0, and
    the last `AOM:` line names `worker`.
  - (b2) the same after an earlier release (an override existed): the override names both previous images again.
  - (c) `unhealthy` site (existing switch): both back.
  - (d) `fail-build-worker` (build-on-server) and `fail-load-<worker image>` (ship): nothing switched, no record file,
    and the message names `worker`.
  - (e) release rollback: deploy COMMIT, then COMMIT2, then COMMIT again. Both services are back on the COMMIT images,
    and no build or copy is repeated for images already present.
  - (f) build-on-server happy path.
- Regression: run `generated-methods.test.ts`, `generated-direct.test.ts` and `own-script-wrapper.test.ts` unchanged.

Web (`apps/web`): `answers` (ssh + extras gives `alsoRebuild` and `write_override` without `imageVar`; registry drops the
extras) and `env-build-settings.test.tsx` (the checkboxes show for ssh ship and build-on-server and are hidden for
registry; the hint is shown).

Server: the preview test from section 3.

Left for testers: a run against a real ssh host (the throwaway sshd of `e2e/tests/deploy-setup-journey.spec.ts`), with
two services, the happy path and a failing second service. Any new E2E spec is the tester's.
