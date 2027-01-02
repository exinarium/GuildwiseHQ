# GWP-551: a ticked one-time job runs once for each new release

## Question

Since GWP-478, a ticked one-time compose service (a `migrate` job) counts as done once its newest container has
`exited 0`. Later deploys skip it, so the migrations of a new release never run. The owner decided on 2026-12-23 that a
ticked job must run once for each released version. It must use that version's image and settings, run after the
backup and before the app of that version starts, and stop the deploy when it fails, leaving the old app running. A
re-deploy of the version that is already running must not run it again. Unticked jobs never run. The dry run and the
guided setup must say all this.

## Findings (code on `development`, 0b4748e8)

1. **Where one-time jobs exist.** Only in the **this-computer** script (`localScript` in
   `packages/shared/src/delivery/setup-compile.ts`), through `compose_up_local.companions`. The ssh script, the direct
   script and the own-script wrapper have no companions (`is_one_shot` appears only at lines 911-1031). The runner
   (`apps/runner/src/delivery/exec.ts`) only spawns the generated script. It keeps the last `AOM: ` line as the failure
   reason (`lastAom`) and the last 6000 characters as `logTail`, and it redacts registered secrets line by line. **No
   runner change is needed.** The server dry run (`requestSetupDryRun`, `requestRecipeDryRun`) runs the same script with
   `AOM_DEPLOY_DRY_RUN=1`. What the dry run "lists" is the script's `would:` lines, so **no server change is needed**
   either.
2. **"Ticked" today.** Without a saved list (`companions` absent), one-time services are left out of the default set
   (`! is_one_shot "$s" || continue`), so they never run. This already meets R5 and R8. With a saved list, a listed
   one-time service is handled by `companion_ok` = `[ "$(svc_state)" = "exited 0" ]`. That is the skip that causes the
   bug.
3. **Order today is wrong for the new rule.** Listed one-time services are started in `localTail()`, *after* the app
   switch (`SWITCHED=1` in the `compose_up_local` step) and after the health wait. They use the plain compose file
   (`dc up -d --no-build --no-deps`), so they never get the new version's image. A failure there happens after the
   switch, so the guard puts the previous app back.
4. **The order of the steps is already enforced.** `validateEnvShape` requires `db_backup` before `compose_up_local`, and
   `compose_run` after the backup and before the restart. If the job runs inside the `compose_up_local` step, between
   the build and the switch, the order backup → (compose_run) → jobs → app start follows without any new validation.
5. **Release identity.** `TAG="$IMAGE:$SHORT"` (commit, 12 characters) is what `done_line` reports as `version` and what
   the "already deployed" shortcut compares (`[ "$PREVIOUS" = "$TAG" ]`, plus every `alsoRebuild` unit).
6. **Rollback guard.** `on_exit` acts only when `SWITCHED=1`. Anything that dies before `SWITCHED=1` leaves the running
   app untouched. That is exactly R3.
7. **Temporary override names.** The deploy and the runner probe accept only `override.yml` and `rollback.yml` in
   `aom-deploy.XXXXXX` as extra compose files (`TEMP_OVERRIDE_FILE_NAMES`). A job started with the same
   `$WORK/override.yml` stays inside that rule.
8. **Earlier scripts.** `earlierScriptsOf()` must recognise the current (GWP-478) script as "an improved version is
   available", not as a hand edit. There are byte-exact fixtures `local-no-companions-earlier.sh` and
   `local-strict-companions-earlier.sh`.
9. **Web.** `CompanionServices.tsx` already marks one-time services ` (runs once)` and leaves them unticked by default
   (`oneShotServiceNames`). Its help text still says one-time services run "after the app is up".
10. **Docs.** The deploy setup user docs are `docs/USER-GUIDE.md` (the Environments section, around lines 1936-1981).
    They have no paragraph on companions or one-time services yet. `docs/guide/guide.html` is built from it
    (`docs/guide/build-guide.mjs`).

## Options

### Where the "ran for version X" record lives (R4: per target, per job, durable)

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. A label on the job's container** | The job runs with a label `guildwise.release=<TAG>`. "Done for X" means its newest container is `exited 0` **and** carries label X | Lives on the target. It is per compose project and per service, survives runner, server and Docker restarts, and cannot drift from what really ran (exit code and release are on the same container). No files, no server, no protocol change | Lost when someone removes the container (`down`, `rm`, a manual `up` that recreates it). The job then runs once more on the next same-version deploy, which errs on the side of running |
| B. A state file on the computer (`~/.local/state/...`) | The script writes `<TAG>` per env and job | Survives container removal | A second piece of state that can disagree with the containers. Needs a durable folder, cleanup and its own permission rules |
| C. A server table | The server stores it per target and job from the deploy report and passes it in an env var | Visible in the UI | Protocol, runner, server and migration work. It is disconnected from the target (a hand-run migration or restore is invisible). Every deploy depends on the server's copy |

**Choice: A.** It builds on the GWP-478 container-state design (one mechanism), needs no new storage and keeps the
record next to the thing it describes.

### Which image the job uses (R1)

The compose file on this computer is fixed. The deploy builds only the app (and the `alsoRebuild` parts) from the
approved version, as `$TAG`. A job has to be matched to that build:

| Job in the compose file | Runs with |
|---|---|
| Same `image:` as the app (or an `alsoRebuild` part), or the same `build:` (context, dockerfile, target) | **The new image of that part** (`$TAG` or that part's tag), named in the override. Nothing is built twice |
| Anything else (its own image, for example `flyway`, or a different build) | The image the compose file names, **not built** (`--no-build`, as today), in a new container |

The job always runs in a **new container** (`up --force-recreate`), with the current compose configuration and
environment file. It never restarts the old exited container. The dry run prints which image each job will use.

### When it runs again (R1/R4)

`job_needed(s)` is true **unless** the running version is this release (`PREVIOUS = TAG`, and every `alsoRebuild` unit is
on its tag) **and** the job's newest container is `exited 0` with label `guildwise.release=<TAG>`.

- New version → it runs. A failed earlier attempt of the same version → it runs.
- The same version is already running and the job succeeded for it → it is skipped, and the log says so.
- The job succeeded for B but the health check failed and A was put back → re-deploying B runs it again. B is not the
  running version (R1). Migrations are expected to be repeatable, as GWP-478 assumed for retries.
- A setup that ran the job under GWP-478 (no label) → it runs once on the next deploy. That is the bug fix itself.

## Design

All shell is in `packages/shared/src/delivery/setup-compile.ts` and is emitted only in the current (non-earlier)
variant. Values still go through `shq`, and service names from the config are used only as `"$s"`.

### 1. Variant flag and earlier scripts

- `ScriptVariant` gets `onceEverJobs?: boolean`: "the script as GWP-478 wrote it". Keep the current
  `companionFunctions`, `localTail` and step lines behind it (the same pattern as `strictCompanions`). Thread `opts`
  into `localStep`, `composeUpCustom` and `localTail`. Job lines are emitted only when
  `!opts.noCompanions && !opts.strictCompanions && !opts.onceEverJobs`.
- `earlierScriptsOf()` for a local env with an up step:
  - with a list: `[strict, onceEver]`;
  - without one: `[noCompanions, strict, onceEver]`. The default variant changes too, because its dry run now lists
    unticked one-time services (R7).
- New byte-exact fixture `packages/shared/test/fixtures/setup/local-once-ever-jobs-earlier.sh`:
  `git show 0b4748e8:packages/shared/test/fixtures/setup/uat.sh` (the no-list variant). For the list variant, compare
  with `localScript(..., { onceEverJobs: true })` built in the test, as for the strict one.

### 2. New functions in `companionFunctions()` (non-strict, non-onceEver)

```bash
# what docker compose says about each service's image and build (one "<service> <key> <value>" line each)
SVC_CFG="$({ { dc --profile '*' config 2>/dev/null || dc config 2>/dev/null; } | awk <shq(SVC_BUILD_AWK)>; } || true)"
svc_cfg() { printf '%s\n' "$SVC_CFG" | awk -v s="$1" -v k="$2" '$1 == s && $2 == k { sub(/^[^ ]+ [^ ]+ /, ""); print; exit }'; }
# the new image a job runs with: the tag of the rebuilt part it shares an image or a build with, or nothing (its own image)
job_image() {   # emitted per rebuilt unit: app first, then alsoRebuild units in order
  same_build "$1" "$SERVICE" && { printf '%s' "$TAG"; return; }
  # same_build "$1" "$SVC_1" && { printf '%s' "$TAG_1"; return; }   (one line per alsoRebuild unit)
  return 0
}
same_build() {
  local k ji; ji="$(svc_cfg "$1" image)"
  [ -n "$ji" ] && [ "$ji" = "$(svc_cfg "$2" image)" ] && return 0
  [ -n "$(svc_cfg "$1" build.context)" ] || return 1
  for k in build.context build.dockerfile build.target; do [ "$(svc_cfg "$1" "$k")" = "$(svc_cfg "$2" "$k")" ] || return 1; done
}
# the ticked one-time jobs, in the order of the saved list (never the app or a rebuilt part)
JOBS=(); for s in <saved list, shq each>; do [ "$s" != "$SERVICE" ] <&& the alsoRebuild skips> && is_one_shot "$s" && JOBS+=("$s"); done
job_record() {  # "<status> <exit code> <release label>" of the job's newest container
  local id
  id="$({ dc --profile '*' ps -a -q "$1" 2>/dev/null || dc ps -a -q "$1" 2>/dev/null; } | head -n 1)" || id=
  [ -n "$id" ] || return 0
  docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "guildwise.release"}}' "$id" 2>/dev/null || true
}
job_needed() { [ "$PREVIOUS" = "$TAG" ] <extras like the shortcut> && [ "$(job_record "$1")" = "exited 0 $TAG" ] && return 1; return 0; }
no_job_pending() { local s; for s in "${JOBS[@]}"; do ! job_needed "$s" || return 1; done; }
```

- Without a saved list, `JOBS=()` is simply empty: emit `JOBS=()` and keep `no_job_pending` trivially true, or do not
  emit them at all. Either way the non-dry-run path of a no-list env must stay as it is.
- `SVC_BUILD_AWK` is an exported TS constant next to `ONE_SHOT_AWK`, with the same skeleton (indents measured, not
  assumed). Under `services:` it prints `svc image <v>` for the service-level `image:`, and for the first level inside
  `build:` it prints `svc build.context <v>`, `svc build.dockerfile <v>` and `svc build.target <v>`, with quotes
  removed. `ONE_SHOT_AWK` stays byte-for-byte the same.
- `find_missing_companions` (non-strict) now skips one-time services in **both** list and default variants
  (`! is_one_shot "$s" || continue`): ticked jobs belong to the job phase, never to the companion phase.
  `companion_ok`, `wait_one_shot` and the one-shot branch of the tail stay only in the `onceEverJobs` variant. The new
  tail is the strict tail text (long-running companions only).

### 3. Running a job (new function)

```bash
# run a ticked one-time job of this release in a new container; it must end with exit code 0
run_job() {
  local s="$1" st waited=0
  dc -f "$OVERRIDE" up -d --no-build --no-deps --force-recreate "$s" </dev/null \
    || die "the one-time job $s did not start (see the compose error above); nothing was switched, the running version stays"
  while :; do
    st="$(svc_state "$s")"
    case "$st" in
      '') die "the one-time job $s has no container after it was started; nothing was switched, the running version stays" ;;
      exited\ *|dead\ *) break ;;
    esac
    if [ "$waited" -ge "$ONESHOT_TIMEOUT" ]; then
      job_tail "$s"; die "the one-time job $s did not finish within ${ONESHOT_TIMEOUT}s (it was left running); nothing was switched, the running version stays"
    fi
    sleep 2; waited=$((waited + 2))
  done
  if [ "${st##* }" != 0 ]; then
    job_tail "$s"
    die "the one-time job $s failed with exit code ${st##* }; nothing was switched, the running version stays"
  fi
  say "ran the one-time job $s for $TAG (exit code 0)"
}
# the last 50 lines of a job, each prefixed (so no line can pass for an AOM: or AOM-DEPLOY line), passwords in URLs hidden
job_tail() {
  local id
  id="$({ dc --profile '*' ps -a -q "$1" 2>/dev/null || dc ps -a -q "$1" 2>/dev/null; } | head -n 1)" || id=
  [ -n "$id" ] || return 0
  say "last lines of the one-time job $1:"
  docker logs --tail 50 "$id" 2>&1 | cut -c1-300 | sed -E 's#(://[^/:@ ]*:)[^@ ]*@#\1****@#g' | while IFS= read -r l; do printf '  %s | %s\n' "$1" "$l"; done || true
}
```

`svc_state` stays (it is already defined in the non-strict functions). Keep `ONESHOT_TIMEOUT=300`, the same as GWP-478.

### 4. Writing the job lines into the override

Append to the `$OVERRIDE` the step already writes. Use the same file, so the containers' `config_files` label stays
accepted:

```bash
write_job_override() {   # appends to "$1"
  local s img
  for s in "${RUN_JOBS[@]}"; do
    img="$(job_image "$s")"
    printf '  %s:\n' "$s"
    [ -z "$img" ] || printf '    image: "%s"\n' "$img"
    printf '    labels:\n      guildwise.release: "%s"\n' "$TAG"
  done >> "$1"
}
```

### 5. The `compose_up_local` step (plain and `composeUpCustom`)

Non-dry-run branch, current variant (`RUN_JOBS` = the jobs with `job_needed`, computed in the step):

```bash
RUN_JOBS=(); for s in "${JOBS[@]}"; do if job_needed "$s"; then RUN_JOBS+=("$s"); else say "skipped the one-time job $s: it already ran for $TAG"; fi; done
if [ "${#RUN_JOBS[@]}" -gt 0 ]; then
  # plain step: write the override as today, then:
  dc -f "$OVERRIDE" build "$SERVICE" </dev/null || die "step N: the build failed; nothing was switched, the previous version still runs"
  write_job_override "$OVERRIDE"
  for s in "${RUN_JOBS[@]}"; do run_job "$s"; done
  SWITCHED=1
  dc -f "$OVERRIDE" up -d --no-build --no-deps "$SERVICE"
else
  SWITCHED=1
  dc -f "$OVERRIDE" up -d --build --no-deps "$SERVICE"      # exactly today's line
fi
```

- In `composeUpCustom`, insert the same `RUN_JOBS` / `write_job_override` / `run_job` lines after the build lines and
  before `SWITCHED=1` (the build is already separate there).
- Emit this `if` only when the step has a saved list. A no-list env keeps today's step lines byte for byte (R8).
- `SWITCHED` stays 0 until every job has passed. A failing job therefore leaves the old app as it was (R3). The guard,
  rollback and health wait are unchanged.
- **Ordering of the log** (AC1/AC5): the `db_backup` step prints `backup saved: …`, then the job lines (`ran the
  one-time job migrate for app:abc… (exit code 0)`), then the app `up`. The steps run in setup order, and validation
  already forces backup before `compose_up_local`.

### 6. The shortcut

`if [ "$PREVIOUS" = "$TAG" ] … && healthy && no_companion_missing && no_job_pending; then` (add `&& no_job_pending` only
when there is a saved list). Inside it, before `already deployed`, print
`say "skipped the one-time job $s: it already ran for $TAG"` for each job (AC3).

### 7. Dry run (R7)

In the step's dry-run branch (current variant):

- With jobs to run:
  - `would "build $TAG from the approved version (nothing is switched yet)"`;
  - then for each job, `would "run the one-time job $s once with <img or its own image (name from svc_cfg)>, after the steps above and before $SERVICE restarts"`,
    or `would "skip the one-time job $s: it already ran for $TAG"`;
  - then `would "restart only $SERVICE (nothing else is stopped)"`.
- With no jobs: today's single `would` line, unchanged.
- In both cases, for every name in `$ONE_SHOT` that is not in `JOBS` (all of them without a list):
  `would "not run $s: a one-time service that is not ticked"`.

Because the dry run prints in step order (backup, then compose_run, then this step), the order backup → jobs → app is
visible. The tail's `would "start …"` part now lists long-running companions only.

### 8. Plain words (`packages/shared/src/delivery/setup.ts`)

In `describeSetupStep`, the `compose_up_local` case: when `s.companions?.length`, append "Ticked services that run once
(such as a migration) run first, once for each new version, with that version; if one fails, the update stops and the
running version stays." No schema change, and no change to stored setup data.

### 9. Web (`apps/web/src/components/environments/CompanionServices.tsx`)

- Under each one-time row (`oneShot.has(s.name)`), add a hint next to the tick box (`data-testid="companion-hint-<name>"`,
  linked with `aria-describedby`): "Runs once on each new version, before the app starts. If it fails, the update stops
  and the current version keeps running."
- Change the paragraph: long-running services "are started when they are not running, after the app is up". Ticked
  services that run once "run before the app, once for each new version". Unticked ones never run.
- MSW `handlers-deploy-setup.ts`: the dry-run mock message can mention the one-time job step. No shape change.

### 10. Docs

- `docs/USER-GUIDE.md`, Environments section (after the "Also rebuild from the approved version" paragraph): add a
  paragraph **Other services this computer starts, and one-time jobs**. It covers the default set, ticking, a ticked job
  running once per new version (with that version's image when it shares the app's image or build, otherwise its own
  image), the order backup → jobs → app, failure (the update stops, the log shows the job's last 50 lines and the exit
  code, the running version stays, and a job that runs too long is left running), a re-deploy of the running version
  skipping it, the record being the job container's `guildwise.release` label (removing that container makes the job
  run again once), and the dry run listing.
- Rebuild `docs/guide/guide.html` with the repo's guide script if that is the convention (`docs/guide/build-guide.mjs`).
- Mark GWP-478's "run until it has succeeded once" as replaced by this report: add one line under its Design heading.

### 11. Backlog

Backlog item `4cec8cc7-110a-4504-a8a7-500597533974` is covered by this card. It is released with the card at finalize,
and no new item is created.

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| Version A: migrate runs once with A's image and settings, before A's app | §5 (`RUN_JOBS`, `run_job` before `SWITCHED=1`), §3 new container, §4 image `$TAG` |
| Version B: runs again once with B's image, before B's app | `job_needed`: `PREVIOUS (A) ≠ TAG (B)` → run; the label becomes B |
| Re-deploying B while B runs: not run, and the log says it was skipped | §6 shortcut `no_job_pending` + skip line; §5 skip line on a full re-deploy |
| B's job exits non-zero: deploy failed, tail and exit code in the log, A still up | §3 `job_tail` + `die` (the summary via `lastAom`); `SWITCHED=0` means the guard does nothing and A keeps running |
| Backup completes before the job | Step order is enforced by `validateEnvShape`; jobs run inside `compose_up_local` (§5) |
| An unticked one-time service is never started | Unchanged default-set exclusion; `find_missing_companions` now skips every one-shot; `JOBS` only from the saved list |
| Dry run lists jobs in order and unticked ones as not run | §7 |
| Guided setup shows the text next to the tick box | §9 |
| No ticked job: exactly as before | No-list envs: same step and tail lines, only extra dry-run `would` lines. With a list but no one-shot at runtime: `RUN_JOBS` is empty, so `up -d --build` is today's line. Existing tests pass; the goldens change only in the companion and dry-run parts |
| Docs and backlog | §10, §11 |

## Tests for the builder

- `packages/shared/test/setup-compile.test.ts`, in the existing "one-time compose services" harness (stubbed `dc` and
  `docker`). Extend the stub: `docker inspect` returns `<status> <code> <label>`, `up --force-recreate` sets
  `STATE[s]` to `AFTER_UP[s]` with the label `$TAG`, `logs --tail` prints canned lines, and the harness records the
  order of `build`, `UP <svc>` and the app `up`.
  - `JOBS` holds only listed one-shots (not proxy, not the app).
  - `job_needed`: new version → run. Same version with `exited 0 <TAG>` → skip. Same version with `exited 1 <TAG>`, or
    with `exited 0 <other>`, or with no container → run.
  - The step (current variant): the order is `build app`, `UP migrate`, `up app`. A failing job (`exited 3`) exits 1,
    stderr has `AOM: the one-time job migrate failed with exit code 3`, stdout has `  migrate | ` lines, `up app` was
    never called and `SWITCHED` is 0. A password in a URL is masked. The timeout message names the job.
  - A same-version re-deploy prints `skipped the one-time job migrate: it already ran for` and runs no `UP migrate`.
  - `job_image`: the same `image:` as the app gives `$TAG`; the same build gives `$TAG`; its own image gives empty;
    with `alsoRebuild` the matching unit's tag.
  - `SVC_BUILD_AWK` on normalised config: image and build keys per service, block scalars ignored.
  - Dry run: the `would` lines in the order build → job → restart, a skipped job line, and `not run X: a one-time
    service that is not ticked` (also without a list).
  - The default variant (no list): the non-dry-run step lines are unchanged, and `find_missing_companions` never lists
    a one-shot.
  - Update the existing GWP-478 tests that expected `ran one-time service`, or the tail starting a listed one-shot: they
    now run against `localScript(..., { onceEverJobs: true })`, or they move to the job phase.
- `packages/shared/test/setup-earlier-scripts.test.ts`: the new byte-exact fixture, and the earlier lists with and
  without a list.
- Goldens (`fixtures/setup/uat.sh` and others) with `UPDATE_GOLDEN=1`. Review the diff: only the companion, step and
  dry-run parts change.
- `describeSetupStep` text with and without `companions`.
- `apps/web/src/test/env-companions.test.tsx`: the hint renders for `migrate (runs once)` and not for `caddy`, and the
  paragraph text is updated.
- For the tester (needs Docker, not for the builder): a project with app + `migrate` (`restart: "no"`, ticked, writing
  `$RELEASE` to a marker volume). Deploy A, then B, then B again; make B's migrate `exit 1` and check A still answers;
  add a `db_backup` step and check the log order.

## Risks

- **The record is lost when the job container is removed** (`docker compose down`, prune, a hand `up` that recreates
  it). The job then runs once more on the next same-version deploy. This is documented and errs on the side of running.
- **The image match is a rule, not a setting.** A job with a different build than the app (its own Dockerfile or
  target) runs with the image its compose file names (not built), as it did before. The dry run names the image, so
  the user can see it. A per-job setting can be added later if needed.
- **Dependencies are not started** (`--no-deps`, as in GWP-478). The database must be running before the job. It
  normally is, since the backup step even requires it. On a first deploy to an empty computer the job can fail; the
  old app (none) is untouched and the message is clear. Do not drop `--no-deps`: compose could recreate a database
  whose config changed.
- **The 300 s limit** is kept from GWP-478. A job that runs longer is left running and the deploy stops. Longer
  migrations belong in a `compose_run` step.
- **Log content.** Registered secrets are redacted by the runner. Passwords inside URLs are masked by the script.
  Other values a migration tool prints are not. Lines are cut to 300 characters and limited to 50.
- **Two copies of the old code** (`onceEverJobs` variant) are needed only to recognise the earlier script.
- **Size:** shared (script + awk + variant), web, docs and tests: about 400-500 changed lines. Recorded as large.

## Out of scope

- The ssh, direct and own-script deploys (they have no one-time services).
- Ordering jobs by their `depends_on` among each other (they run in the order of the saved list).
- A UI list of "ran for version" records.
