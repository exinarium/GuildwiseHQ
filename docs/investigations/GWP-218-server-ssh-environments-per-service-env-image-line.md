# Server (ssh) environments: per-service `.env` image lines for several rebuilt services

Backlog item: 7cad8fbb-381c-4ecf-b32e-e5bb90604e76 (part 2 of GWP-212; follow-up to GWP-193 and GWP-217).
Base: `development` at `a905c7da` (GWP-193 landed), designed on top of the GWP-217 design
(`docs/investigations/GWP-217-server-ssh-environments-several-rebuilt-compose-se.md`, commit `885ae8bf` on its card
branch, not landed yet).

## The question

An ssh environment that rebuilds several compose services (`app.alsoRebuild`) always switches every service through
`docker-compose.guildwise.yml`, and a setup that pins its image in the server's `.env` (`app.imageVar`) is refused when
it also has `alsoRebuild`. How do we let every rebuilt service optionally pin its image in its own `.env` line
(`AlsoRebuild.imageVar`), switch the `.env` services and the override services together in one step, and roll every one
of them back together, for all three methods, while existing setups stay byte-identical?

## Findings

### Where things sit today

| Place | Today |
| --- | --- |
| `packages/shared/src/delivery/setup.ts` `AlsoRebuildSchema` (line 229) | `service`, `imageName`, `build`; `.strict()`. No `imageVar`. |
| `setup.ts` `validateBuildShape` (line 738-749) | ssh + `alsoRebuild` + `app.imageVar` gives "Several parts on a server are switched together in docker-compose.guildwise.yml ... the settings line X is not used". (GWP-217 removes the registry refusal next to it and keeps this one as a single `if`.) |
| `setup.ts` `validateEnvShape` (line 617-660) | Switch step = `app.imageVar ? 'set_image_var' : 'write_override'`; `env_backup` only with `app.imageVar`. |
| `setup.ts` `describeSetupStep` (line 803) | The several-services block has no `set_image_var` text. |
| `setup-compile.ts` `usesOverride` (line 969) | `!env.app.imageVar`. Drives `remoteState` (origin check `guildwise_override` vs `none`, the `ovr` flag), `sshFunctions` (`write_override`/`remove_override` vs `set_image_var`; `compose_up_remote` with/without the override; `compose_run_remote` run.yml vs `export VAR=tag`). |
| `setup-compile.ts` `set_image_var()` (line 1007) | Rewrites one `.env` line on the server (tmp copy + `mv`). Drops a leading `export `, removes later duplicates, appends the line when missing. |
| `setup-compile.ts` `sshManyFunctions`, `sshGuardMany`, `sshStepMany` (lines 1069-1155, 1284-1330, 1708-1799) | The GWP-193 multi path: `record_previous`, `write_override_many`, `rollback_override_many`, `compose_up_remote_many`, `wait_services_remote`; `sshStepMany` has a `write_override` case, none for `set_image_var`. |
| `setup-compile.ts` `remoteState` (line 900) | Reads `.env`'s value of `$IMAGE_VAR` (app only) with `ENV_VALUE_AWK`; extras: `running_n` only. |
| `packages/shared/src/delivery/setup-templates.ts` `sshShipEnv` (line 137) | `env_backup` + `set_image_var` exactly when `a.imageVar` is given. |
| `apps/web/src/components/environments/answers.ts` | `imageVarOf` (375) takes the folder's first image variable; `AlsoRebuildAnswers` (504) has no `imageVar`; `withBuildSettings` (547) builds `alsoRebuild`; `sshSeveralParts` (627) and `buildEnv` (655) drop `imageVar` when parts are ticked; `answersFromEnv` (874) reads `alsoRebuild` back. |
| `apps/web/.../BuildSettings.tsx` (224-229) | Hint "named together in docker-compose.guildwise.yml ... the settings line X is no longer changed". |
| `apps/web/.../EnvDetails.tsx` (116-135) | The app's "How is the version of the app named on the server?" select: override (recommended) or "The setting X in the .env file", from `envKeys` matching `IMAGE|TAG|VERSION`. |
| `apps/web/.../EnvironmentCard.tsx` (144-152, 686) | "Move to another server" is allowed when `app.imageVar` is set. A several-parts setup never had `app.imageVar` until now. |
| `apps/server/src/delivery/setup.ts` `needsV2` (357) | `!e.app.imageVar || steps include override/registry/build-on-server kinds`. |
| `apps/runner/src` | Only parses `setup.json` (`bundle.ts:277`, so the server can spot hand-edited scripts) and runs compiled scripts. The switch and rollback are entirely in the generated script. |

So the card's "apps/runner: ssh switch and roll back" is in the **script compiler** (`packages/shared`), and the
runner work is test harness only (`apps/runner/test`), as it was for GWP-193 and GWP-217.

### Facts that shape the design

1. **Byte-identical output for every existing setup.** The goldens (`packages/shared/test/fixtures/setup/methods/*.sh`:
   `copy.sh`, `copy-envvar.sh`, `copy-many.sh`, `build-on-server*.sh`, `registry*.sh`, plus `production.sh` and the compile
   snapshot, and GWP-217's new `registry-many.sh`) must not change. Today an `alsoRebuild` setup can never have an
   `imageVar` (refused), so **every new line can sit behind one predicate**:
   `sshEnvMany(env) = sshMany(env) && anyImageVar(env.app)`. No setup that is valid today satisfies it.
2. **Compose file precedence decides the switch mechanism.** A later `-f` file's `image:` replaces the compose file's
   `image: ${VAR}`. So a service that switches through `.env` must **not** be named in `docker-compose.guildwise.yml`, or
   the override wins and the `.env` line has no effect. An environment that ran GWP-193's several-parts path has an
   override that names every service, so turning on an `imageVar` for one of them must also take it out of the override.
3. **`run.yml` works for every service.** The many `compose_run_remote` adds a temporary file that names the run
   service's image. That beats both `image: ${VAR}` and the override, so it is correct whether the run service switches by
   `.env` or by override. No `export VAR=tag` variant is needed in the many path.
4. **Exact restore needs the exact old lines, on the server.** Sending old `.env` values to this computer and writing them
   back would (a) pass `.env` text through the deploy log path and (b) lose values that do not pass the image-reference
   character filter the script uses (`[A-Za-z0-9._/:@-]`). Keeping a snapshot of the named lines next to `.env` and
   restoring from it on the server avoids both.
5. **The compose services already report their image text.** `ProbeComposeService.image` keeps the raw text
   (`${WORKER_IMAGE}`, `${WORKER_IMAGE:-acme/worker:1}`), and the folder's `imageVars`/`envKeys` list the `.env` keys
   (`probe.ts:1057-1146`). The var a service pins is the one its `image:` names. Today `imageVarOf` just takes the first
   image variable of the folder, which can be the worker's.
6. **Zod refinements still run on a "dirty" object.** A regex failure inside `AlsoRebuildSchema` and a message from
   `validateEnvShape` (called from the env `superRefine`, line 436) would both appear. To get **one** message that names
   the service, the schema takes a bounded string, and `validateBuildShape` checks the name.
7. **The fake docker does not interpolate `.env`.** `apps/runner/test/fixtures/fake-flow-docker.sh` `effective_image`
   (line 69) takes the last literal `image:`. The runner tests need it to resolve `${VAR}` / `${VAR:-default}` from
   `<project dir>/.env` (additive, since E2E also uses it).

## Options compared

### A. How the switch step is modelled in the setup

| Option | Existing setups unchanged | Validation | Notes |
| --- | --- | --- | --- |
| **A1. Switch step = `set_image_var` when any rebuilt service has an `imageVar`, else `write_override`** | Yes (single: "any" means `app.imageVar`; GWP-193/217 multi: none have one) | One rule (`anyImageVar`), same `wrongSwitch` messages | The many `set_image_var` step also names the services without a line in the override. Its step text says so. |
| A2. Step kind still follows `app.imageVar` only | Yes | Same as today | App without a line + worker with a line gives a `write_override` step that edits `.env`: confusing text, and `env_backup` refused. |
| A3. A new step kind (`switch_many`) | Yes | New kind in `ALLOWED`, chain, order, `needsV2`, the web, docs | More churn for no gain. |

**Choice: A1.**

### B. Restoring `.env` on a rollback

| Option | Exact | Secrets | Notes |
| --- | --- | --- | --- |
| B1. Write back the previous values read in `remoteState` (like the single path writes `$PREVIOUS`) | No: loses values outside the character filter, loses "line was absent", drops `export ` | Values travel to this computer | Single path behaviour; not good enough for AC 3. |
| B2. Restore the whole `.env` from a full copy | Yes | A full copy of `.env` (all secrets) per deploy | Overwrites any other line changed in between. Not line-targeted (requirement 5). |
| **B3. Snapshot only the named lines (exact text, all occurrences, or "absent") on the server before the switch; restore those lines from it** | Yes | Only the image lines are copied, `umask 077`, never printed | One more server folder per deploy (`.guildwise-switch-before-<version>/`). |

**Choice: B3.** The same snapshot also keeps an exact copy of `docker-compose.guildwise.yml` (or "absent"), so the
override comes back exactly as it was. GWP-193 regenerated it from `PREVIOUS_n`, which is wrong here: a GWP-193-era
override may name services that now use `.env` (fact 2).

### C. Where the `.env` rewrite runs

On the server, inside the generated script's `remote ... <<'AOM_REMOTE'` calls, as the single `set_image_var` does today.
The runner does not change (it never edits server files itself). No other option is reasonable.

### D. `.env` rewrite semantics

| Point | Single `set_image_var` today | New many rewrite |
| --- | --- | --- |
| Matching | `export`/leading spaces stripped, `index(l, VAR "=") == 1` | Same matcher (identical to `ENV_VALUE_AWK`). |
| Duplicates | First occurrence rewritten, later ones **deleted** | **Every** occurrence rewritten in place, so whichever one compose reads gets the new value and the line count stays the same. |
| `export ` prefix / indentation | Dropped | **Kept** (requirement 5). |
| CRLF | Kept | Kept. |
| Missing line | Appended | Appended. Rollback removes it again (the snapshot says "absent"). |
| Quoting of the new value | Unquoted | Unquoted (an image reference needs none). |

The single path is not changed (byte-identical rule).

## Recommendation and design

### 1. Data model and validation (`packages/shared/src/delivery/setup.ts`)

```ts
export const AlsoRebuildSchema = z
  .object({
    service: ServiceNameSchema,
    imageName: ImageNameSchema,
    build: ServiceBuildSchema.optional(),
    /**
     * On a server: the `.env` key that pins this service's image (`WORKER_IMAGE`). Absent: it is named in
     * docker-compose.guildwise.yml. The name is checked in validateBuildShape, so the message names the service.
     */
    imageVar: z.string().max(64).optional(),
  })
  .strict();

/** Does any rebuilt service of this app pin its image in the server's `.env`? */
export const anyImageVar = (a: Pick<SetupApp, 'imageVar' | 'alsoRebuild'>): boolean =>
  !!a.imageVar || (a.alsoRebuild ?? []).some((x) => !!x.imageVar);
```

Existing stored setups have no `imageVar` on their parts, so they parse and behave as before. No migration.

`validateEnvShape` (ssh block):

```ts
const envSwitch = anyImageVar(e.app);
const switchStep: DeployStepKind = envSwitch ? 'set_image_var' : 'write_override';
const wrongSwitch: DeployStepKind = envSwitch ? 'write_override' : 'set_image_var';
// messages unchanged
...
if (kinds.includes('env_backup') && !envSwitch) out.push('There is no settings line to save a copy of: ...');
```

For a single service `anyImageVar` is `!!app.imageVar`, so nothing changes there.

`validateBuildShape`: delete the `if (a.imageVar)` refusal that GWP-217 leaves in the ssh block. Add, for every hosting
(after the existing `extra.forEach`):

```ts
const lines = [
  ...(a.imageVar ? [{ service: a.service, v: a.imageVar }] : []),
  ...extra.flatMap((x) => (x.imageVar !== undefined ? [{ service: x.service, v: x.imageVar }] : [])),
];
for (const x of extra)
  if (x.imageVar !== undefined && !EnvVarNameSchema.safeParse(x.imageVar).success)
    out.push(`"${x.service}": the settings line ${x.imageVar || '(empty)'} is not a valid name (UPPER_SNAKE_CASE, like WORKER_IMAGE).`);
lines.forEach((l, i) => {
  const first = lines.findIndex((y) => y.v === l.v);
  if (first !== i)
    out.push(`"${l.service}" uses the settings line ${l.v}, which "${lines[first]?.service}" already uses: each part needs its own line.`);
});
if (e.hosting === 'this_computer' && extra.some((x) => x.imageVar))
  out.push('A settings line per part is only used on a server.');
```

(The app's own `imageVar` keeps `EnvVarNameSchema` in `SetupAppSchema`, unchanged.)

`describeSetupStep`, several-services block: add

```ts
case 'set_image_var': {
  const envParts = units with an imageVar; const ovParts = the others;
  return `Switch the server to the new versions of ${names} together: only the ${vars.join(', ')} line(s) of its settings file (.env) change${ovParts.length ? `, and ${ovNames} ${ovParts.length > 1 ? 'are' : 'is'} named in docker-compose.guildwise.yml next to your compose file` : ''}. The lines and images each part had before are recorded next to it first, and every part goes back together if an update fails.`;
}
```

and, when `anyImageVar`, let the `compose_up_remote` text say "from your own compose files" instead of naming the
override. Single texts stay as they are.

### 2. Template (`packages/shared/src/delivery/setup-templates.ts`)

`SshShipAnswers` gets `envSwitch?: boolean` ("some rebuilt service pins its image in `.env`"). In `sshShipEnv`:
`const envSwitch = a.envSwitch ?? !!a.imageVar;`, which then decides `env_backup` and `set_image_var` vs
`write_override` (today both use `a.imageVar`). `app.imageVar` is still set only from `a.imageVar`. Existing callers do
not pass it, so they get the same steps.

### 3. Script compiler (`packages/shared/src/delivery/setup-compile.ts`)

Every new line sits behind `const sshEnvMany = (env) => sshMany(env) && anyImageVar(env.app)`. Shared lines stay
untouched.

#### 3.1 Units and predicates

- `BuildUnit` gets `imageVar: string | undefined`, `ivar` (`'IMAGE_VAR'` for n=1, `IMAGE_VAR_n` otherwise) and `cur`
  (`'CURRENT_IMAGE'` / `CURRENT_n`). `buildUnits` fills them from `a.imageVar` / `x.imageVar`. Adding fields changes no output.
- `const overrideAware = (env) => usesOverride(env) || sshMany(env)`. Use it **instead of `usesOverride`** in
  `remoteState` (origin check `guildwise_override`, the `ovr` flag) and in `sshFunctions` (`const ov = overrideAware(env)`).
  For every setup that is valid today the value is the same (single: `sshMany` false; GWP-193/217 multi: `usesOverride`
  already true), so the goldens do not move. For `sshEnvMany` it means: an existing Guildwise override is accepted by the
  origin check, `compose_up_remote*`/`compose_run_remote` add it when present, and `compose_run_remote` uses `run.yml`
  (fact 3). Keep `usesOverride` itself, `switchFn` and `rollbackFn` for the single path.

#### 3.2 `sshScript`

- Variables, `sshEnvMany` only: `IMAGE_VAR_n=<shq(x.imageVar ?? '')>` for every extra, after `IMAGE_VAR=...`.
- "Already deployed", `sshEnvMany` only: add `[ "$CURRENT_IMAGE" = "$TAG" ]` when the app has a line, and
  `[ "$CURRENT_n" = "$TAG_n" ]` for each extra with a line, so a stale `.env` line is not skipped.

#### 3.3 `remoteState` (`sshEnvMany` only)

Pass the extras as **pairs** `"$SERVICE_n" "$IMAGE_VAR_n"` (empty var for a part without a line), loop
`while [ "$#" -ge 2 ]`, and print `image_<i>=<value>` next to `running_<i>` (reuse `ENV_VALUE_AWK` with `VAR="$v"`, only
when `$v` is set and `.env` exists). Locally parse `CURRENT_n` with the same `sed` + character-class cleaning as
`CURRENT_IMAGE`, and `say "settings point at ($SERVICE_n): ${CURRENT_n:-nothing}"` only for parts with a line. This prints
image references only, as the single path already does for the app. No other `.env` line is read.

#### 3.4 Server functions (`sshManyFunctions`, `sshEnvMany` only): three new functions

`record_switch_state VAR...`: before `SWITCHED=1`. It snapshots the named lines and the override:

```sh
set -eu
dir=$1; short=$2; shift 2
envf="$dir/.env"; ov="$dir/docker-compose.guildwise.yml"; snap="$dir/.guildwise-switch-before-$short"
[ -f "$envf" ] || { echo "AOM: there is no .env in $dir" >&2; exit 51; }
umask 077
tmp="$snap.aom-tmp.$$"; trap 'rm -rf -- "$tmp"' EXIT
rm -rf -- "$tmp"; mkdir -- "$tmp"
# only the named lines, exactly as they are, every occurrence in order (never printed)
VARS="$*" awk 'BEGIN { n = split(ENVIRON["VARS"], v, " "); for (i = 1; i <= n; i++) want[v[i]] = 1 }
  { l = $0; sub(/\r$/, "", l); sub(/^[ \t]*(export[ \t]+)?/, "", l); k = l; sub(/=.*/, "", k)
    if ((k in want) && index(l, k "=") == 1) print k "\t" $0 }' "$envf" > "$tmp/env-lines"
if [ -f "$ov" ]; then cp -p -- "$ov" "$tmp/override"; fi
rm -rf -- "$snap"; mv -- "$tmp" "$snap"
echo "recorded the settings lines and the override file in $snap" >&2
```

`switch_many NE VAR TAG ... SERVICE TAG ...`: the switch, one remote call:

```sh
set -eu
dir=$1; ne=$2; shift 2
envf="$dir/.env"; ov="$dir/docker-compose.guildwise.yml"
etmp="$envf.aom-tmp.$$"; otmp="$ov.aom-tmp.$$"; trap 'rm -f -- "$etmp" "$otmp"' EXIT
pairs=; i=0
while [ "$i" -lt "$ne" ]; do pairs="$pairs$1=$2
"; shift 2; i=$((i + 1)); done
cp -p -- "$envf" "$etmp"     # keeps the owner and mode; awk then overwrites the content
PAIRS="$pairs" awk '
  BEGIN { n = split(ENVIRON["PAIRS"], p, "\n"); for (i = 1; i <= n; i++) if (p[i] != "") { k = p[i]; sub(/=.*/, "", k); val[k] = substr(p[i], length(k) + 2); ord[++m] = k } }
  { cr = ($0 ~ /\r$/ ? "\r" : ""); l = $0; sub(/\r$/, "", l); pre = l; sub(/^[ \t]*(export[ \t]+)?/, "", l)
    pre = substr(pre, 1, length(pre) - length(l)); k = l; sub(/=.*/, "", k)
    if ((k in val) && index(l, k "=") == 1) { print pre k "=" val[k] cr; seen[k] = 1; next }
    print }
  END { for (j = 1; j <= m; j++) if (!(ord[j] in seen)) print ord[j] "=" val[ord[j]] }' "$envf" > "$etmp"
if [ "$#" -gt 0 ]; then
  { printf '# Written by Guildwise. It names the version that runs; your own compose file is not changed.\nservices:\n'
    while [ "$#" -ge 2 ]; do printf '  %s:\n    image: "%s"\n' "$1" "$2"; shift 2; done; } > "$otmp"
fi
mv -- "$etmp" "$envf"
if [ -f "$otmp" ]; then mv -- "$otmp" "$ov"; else rm -f -- "$ov"; fi
echo "switched the settings lines in $envf and the override file in $dir" >&2
```

- A part without a line goes into the override. If **no** part is left for the override, the override file is removed
  (fact 2). A GWP-193-era override that named every part is cleaned up this way, and the snapshot can still put it back.
- Only variable names and paths are echoed. The tags are passed as arguments, as `write_override_many` already does.

`restore_switch_state VAR...`: the rollback of both files, one remote call:

```sh
set -eu
dir=$1; short=$2; shift 2
envf="$dir/.env"; ov="$dir/docker-compose.guildwise.yml"; snap="$dir/.guildwise-switch-before-$short"
[ -d "$snap" ] || { echo "AOM: nothing was recorded in $snap" >&2; exit 52; }
etmp="$envf.aom-tmp.$$"; otmp="$ov.aom-tmp.$$"; trap 'rm -f -- "$etmp" "$otmp"' EXIT
cp -p -- "$envf" "$etmp"
VARS="$*" awk -F '\t' '
  BEGIN { n = split(ENVIRON["VARS"], v, " "); for (i = 1; i <= n; i++) { want[v[i]] = 1; ord[i] = v[i] } }
  FILENAME == ARGV[1] { k = $1; old[k, ++cnt[k]] = substr($0, length(k) + 2); next }   # the snapshot (may be empty)
  { l = $0; sub(/\r$/, "", l); sub(/^[ \t]*(export[ \t]+)?/, "", l); k = l; sub(/=.*/, "", k)
    if ((k in want) && index(l, k "=") == 1) { j = ++at[k]; if (j <= cnt[k]) print old[k, j]; next }
    print }
  END { for (i = 1; i <= n; i++) { k = ord[i]; for (j = at[k] + 1; j <= cnt[k]; j++) print old[k, j] } }' "$snap/env-lines" "$envf" > "$etmp"
mv -- "$etmp" "$envf"
if [ -f "$snap/override" ]; then cp -p -- "$snap/override" "$otmp"; mv -- "$otmp" "$ov"; else rm -f -- "$ov"; fi
echo "put the settings lines and the override file back as they were before $short" >&2
```

(`FILENAME == ARGV[1]` and not `NR == FNR`, because the snapshot can be empty. The builder checks both awk programs with
busybox awk and mawk as well as gawk, the same as the existing ones.)

#### 3.5 `sshGuardMany` (`sshEnvMany` variant)

Add `RESTARTED=0` next to `SWITCHED=0`. In `on_exit`, when `SWITCHED=1 && FINISHED!=1`:

```bash
if [ "$RESTARTED" != 1 ]; then
  # nothing was restarted yet: only the files changed, so they are put back whatever the rollback setting says
  if restore_switch_state <every var with a line>; then say "the settings lines and docker-compose.guildwise.yml are as they were; nothing was restarted"
  else say "ROLLBACK FAILED: put the lines back from $APP_DIR/.guildwise-switch-before-$SHORT by hand (nothing was restarted)"; fi
elif <env.rollback>; then
  local BACK=()            # as today: every unit with a previous image different from its tag
  ...
  say "putting the previous versions back: ${BACK[*]:-(no part ran before)}"
  if restore_switch_state <vars> && { [ "${#BACK[@]}" -eq 0 ] || compose_up_remote_many 0 "${BACK[@]}"; }; then
    [ "${#BACK[@]}" -eq 0 ] || { if wait_healthy 60; then say "rolled back ${BACK[*]}"; else say "still not healthy after going back"; fi; }
  else
    say "ROLLBACK FAILED: ${BACK[*]} may still be running the new version. The settings lines and override file from before are in $APP_DIR/.guildwise-switch-before-$SHORT, the images each part ran in $APP_DIR/.guildwise-previous-before-$SHORT; put them back by hand."
  fi
  [ -z "$BACKUP_FILE" ] || say "the database was NOT rolled back; ..."
else
  say 'automatic rollback is switched off; <names> may be running the new version'
fi
```

The `FAIL_MSG` re-print and the exit code stay as in GWP-193. The files are always restored when `SWITCHED=1`, even when
no part has a previous container, so no `.env` line is ever left changed (AC 5).

#### 3.6 `sshStepMany` (`sshEnvMany` only)

- New case `set_image_var` (validation makes it the switch step exactly when `anyImageVar`):

  ```bash
  # step N: switch the server to the new versions of app, worker, cron together (.env lines; docker-compose.guildwise.yml)
  if [ "$DRY_RUN" = 1 ]; then
    would "set $IMAGE_VAR=$TAG (now: ${CURRENT_IMAGE:-not set}), $IMAGE_VAR_2=$TAG_2 (now: ${CURRENT_2:-not set}) in $APP_DIR/.env; name $TAG_3 for $SERVICE_3 in $APP_DIR/docker-compose.guildwise.yml"
  else
    record_previous "$SERVICE" "$PREVIOUS" "$SERVICE_2" "$PREVIOUS_2" ... || die "step N: could not record the running images on the server; nothing was switched"
    record_switch_state "$IMAGE_VAR" "$IMAGE_VAR_2" || die "step N: could not record the settings lines on the server; nothing was switched"
    SWITCHED=1
    switch_many 2 "$IMAGE_VAR" "$TAG" "$IMAGE_VAR_2" "$TAG_2" "$SERVICE_3" "$TAG_3" || die "step N: could not switch the settings lines and docker-compose.guildwise.yml on the server (every part is put back)"
  fi
  ```

  The vars, pairs and `NE` are known at compile time from `buildUnits` (a part with a line uses `"$<ivar>" "$<tag>"`,
  the others `"$<svc>" "$<tag>"`).
- `compose_up_remote`: the same lines as the GWP-193 case, plus `RESTARTED=1` right before `compose_up_remote_many 0`.
  Emit this variant only for `sshEnvMany`, so `copy-many.sh` stays the same.
- `env_backup`, `compose_run`, builds, copies, push and pull: unchanged (GWP-193/GWP-217 cases). `compose_run` uses
  `run.yml` through `overrideAware` (fact 3).
- `sshTail`: unchanged (`released: <svc> runs <tag>` per part).

#### 3.7 Methods

Builds, copies (`ship_image_ssh`), server builds, and GWP-217's per-part push/pull all happen **before** the switch step
(validated order), so the switch above is the same for all three methods. The registry tags (`TAG_n="$REGISTRY/$TAG_n"`,
GWP-217) are just what goes into `.env` / the override.

### 4. Server (`apps/server/src/delivery/setup.ts`)

- `needsV2`: add `|| !!e.app.alsoRebuild` for ssh. A ship + `app.imageVar` + parts setup no longer has `write_override`,
  but it still needs a runner that knows the several-parts script and the new strict schema field.
- `previewSetup` / `buildSettingsLint`: no change (generic). Add one preview test: ssh, two parts, the worker with
  `imageVar`, all three methods. Expect no `issues`, `set_image_var` accepted, and `needsV2` true.

### 5. Web (`apps/web`)

`components/environments/answers.ts`
- `AlsoRebuildAnswers` gets `imageVar?: string`.
- `imageVarOfService(stack, service, candidates)`: the variable named in that compose service's `image:`
  (`/\$\{?([A-Za-z_][A-Za-z0-9_]*)/`), when it is one of the folder's `.env` keys (`imageVars` names or `envKeys`); else `''`.
  `imageVarOf(report, stack, service?)`: when `service` is given, try `imageVarOfService` first, then today's rule.
  `EnvironmentDialog.pickStack` passes the app service, so the app no longer picks the worker's variable.
- `withBuildSettings`: add `...(a.hosting === 'ssh' && x.imageVar?.trim() ? { imageVar: x.imageVar.trim() } : {})` per part.
- `buildEnv`: pass `imageVar: a.imageVar` whenever set (drop `&& !sshSeveralParts(a)`), and
  `envSwitch: !!a.imageVar || extras.some((x) => x.imageVar)`, where `extras` is the **same filtered list**
  `withBuildSettings` stores (factor a small `extrasOf(a)` helper so both read the same list).
- `answersFromEnv`: `...(x.imageVar ? { imageVar: x.imageVar } : {})` per part.
- `sshSeveralParts`: keep it (hint only). Update its doc comment.

`components/environments/BuildSettings.tsx`
- New prop `imageVars: string[]` (the same candidate list `EnvDetails` already computes; pass it in, and pass `report`
  or a precomputed default for the guess).
- When a part is ticked on ssh, set `imageVar: imageVarOfService(stack, name, imageVars)` (empty if none).
- Under each ticked part on ssh: a `Select` "How is the version of <name> named on the server?" with "In
  docker-compose.guildwise.yml next to the compose file" (value `''`) and "The setting X in the .env file" for each
  candidate plus the current value. Test id `also-rebuild-<name>-imagevar`. The error under it repeats the shared rule:
  a duplicate of the app's or another part's variable gives `"<name>" uses the settings line X, which "<other>" already uses`.
- Hint `also-rebuild-server-hint`: "On a server, all parts switch together: a part with a settings line changes only that
  line of .env; the others are named in docker-compose.guildwise.yml next to your compose file." Drop "the settings line
  X is no longer changed".

`EnvDetails.tsx`: pass `imageVars` to `BuildSettings`. The app's existing select stays the app's variable.

`EnvironmentCard.tsx`: `canMove` also requires `!env.app.alsoRebuild`. `moveBlocked` message for that case: "Moving an
environment that rebuilds several parts to another server is not available yet." Without this, a parts setup with
`app.imageVar` would become movable through a path (`move.ts`) that only knows the app's line.

No existing stored setup gets an `imageVar` by itself: `pickStack` (the probe guess) only runs for a new environment
(`editing` false), and reopening reads `env.app.imageVar` / `x.imageVar`, which are absent for existing setups.

### 6. Runner

No change in `apps/runner/src`. Test harness only (section 9).

### 7. Docs (`docs/USER-GUIDE.md`, line 1700 "Several parts on a server")

Replace "Because one file names every image, the settings line (`.env`) is not used for several parts: ..." with:
each part (the app included) can name its version in its own `.env` line. Only those lines change, and every other line,
comment and their order stay as they are. The other parts are named in `docker-compose.guildwise.yml`, and if every part
has a line, that file is removed. Before the switch, the lines and the override file are kept in
`.guildwise-switch-before-<version>/` next to the compose file. If anything fails, the lines and the file are put back
together with the images. Two parts cannot share a line. Remove the last sentence ("If you later go back to rebuilding
only the app with a settings line, remove docker-compose.guildwise.yml ... by hand"): switching a part to its own line now
removes it from the override. That sentence stays true for the single-app `.env` path, so reword it for that case only.
Also add "with a registry" to the method list if GWP-217 has not already done so.

### 8. Secrets

- `.env` content never goes to this computer. Only the values of the **named** lines are read (`ENV_VALUE_AWK`, filtered
  to image-reference characters) for "settings point at", as the single path already does for the app.
- The snapshot holds only the named lines plus the override (image references). It is created with `umask 077`, and its
  content is never echoed.
- Every remote `echo` names files and variables, never values. The ship summary is the last `AOM:` line and the
  `released:` lines (image references).

## Assumptions about unlanded dependencies (GWP-217)

1. GWP-217 removes only the registry refusal in `validateBuildShape` and keeps the `imageVar` refusal as one separate
   `if` there (its section 1). GWP-218 deletes that `if`.
2. GWP-217 keeps the several-services switch as the `write_override` case of `sshStepMany` with `record_previous` /
   `write_override_many`, and keeps `buildUnits` / `TAG_n` / `PREVIOUS_n` / `SERVICE_n` names, adding
   `TAG_n="$REGISTRY/$TAG_n"` and per-part push/pull cases before the switch. GWP-218 only adds a `set_image_var` case
   and a `compose_up_remote` variant behind `sshEnvMany`.
3. GWP-217 changes `sshSeveralParts` to include the registry method and keeps `buildEnv` dropping `imageVar` while parts
   are ticked (`&& !sshSeveralParts(a)`). GWP-218 removes that condition.
4. GWP-217 removes the `also-rebuild-registry` note in `BuildSettings.tsx` and shows the parts list for every method,
   with a reference line per part for the registry. GWP-218 adds the per-part select under it.
5. GWP-217 adds the golden `methods/registry-many.sh` and `generated-methods-many.test.ts` registry cases (with the
   `fail-push-*` / `fail-pull-*` fake switches). GWP-218 adds `*-envvar-many` goldens next to them and reuses the fake.

If an assumption is wrong after GWP-217 lands, the GWP-218 change stays the same in kind: the new code is a separate
predicate (`sshEnvMany`) and separate cases. Only the anchor lines move.

## Risks

- **Golden drift (main risk).** `overrideAware` replaces `usesOverride` in shared code. It is only correct if its value is
  the same for every valid setup today. Run `setup-compile`, `setup-methods`, `setup-build-settings`, `setup-ssh-many`,
  `setup-ssh-build-args`, `setup-runner-release` and `setup-earlier-scripts` **without** `UPDATE_GOLDEN`. Only new golden
  files may appear.
- **awk portability.** The server's awk may be busybox or mawk. Keep to POSIX awk: `split`, `index`, `substr`, `sub`,
  `ENVIRON`, `FILENAME`/`ARGV`. No `gensub`, no `-v` with values. Test both programs with every awk available in CI (at
  least `busybox awk` if present).
- **A final newline is added** when `.env` did not end with one (awk prints every record with `\n`). The single path
  does the same. Document it in a test and accept it.
- **Old runners.** `AlsoRebuildSchema` is `.strict()`, so a runner older than this change fails to parse a `setup.json`
  with `alsoRebuild[].imageVar`. `bundle.ts` then just omits `setup`, and the server cannot spot hand-edited scripts. The
  `needsV2` change keeps such setups off runners without `deploy-setup:2`. A v2 runner that is older than this card still
  parses strictly. This loses only the hand-edit check, not the deploy. Accept it and note it in the changelog.
- **Drift between `.env` and what ran.** Rollback restores the `.env` lines as they were, not the image the container
  ran. If they differed before the deploy (someone started another tag by hand), the part comes back on the `.env` value.
  This is the stated requirement (restore the previous line). The "settings point at" and "server runs" log lines show
  both values.
- **A part with no previous container** keeps running the new image after a rollback (same as GWP-193), but its `.env`
  line is still put back. The log says so.
- **Timeouts and leftovers**: as GWP-193/217. The new snapshot is one small folder per version. Keep it and do not prune
  it, the same as `.guildwise-previous-before-*` today. Say so in the guide.
- **Fake docker shared with E2E.** The `.env` interpolation in `effective_image` must be additive: only a value
  containing `$` is resolved, and a missing variable falls back to the `:-default` or to empty, as compose does.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| `AlsoRebuild` accepts an optional `imageVar`; ssh + `alsoRebuild` + `imageVar` accepted for all three methods | 1 (schema, refusal removed, `anyImageVar` switch rule), 2 (`envSwitch`), 4 (`needsV2`) |
| After a ship, each part with a line has its `.env` line set to the new reference and runs it; the others run it through the override | 3.4 `switch_many`, 3.6 `set_image_var` + `compose_up_remote` (many), `wait_services_remote` (checks each container's image), 3.1 `overrideAware` |
| Other lines, comments, ordering unchanged after switch and rollback | 3.4 (line-targeted awk, prefix and CR kept, every occurrence in place), D (semantics), tests (byte comparison) |
| Rollback restores previous `.env` values and previous images of all parts together | 3.4 `record_switch_state` / `restore_switch_state` (exact lines + exact override), 3.5 one restore + one `compose_up_remote_many`; release rollback = a re-run at the old commit (GWP-193 finding) |
| Switch fails for any service: no `.env` line left changed, no service switched | 3.5 `RESTARTED=0` path always restores the files; builds/copies/pulls fail before `SWITCHED=1`; failure after the restart: full rollback |
| Validation refuses an invalid name and a shared `imageVar`, naming the service | 1 `validateBuildShape` messages (one message each, fact 6); 5 the same rule shown under the select |
| Dialog sets or clears a variable per part, saved and shown on reopen | 5 (`AlsoRebuildAnswers.imageVar`, `withBuildSettings`, `answersFromEnv`, the per-part select, `imageVarOfService`) |
| Setups without any `imageVar` behave exactly as before | Fact 1, `sshEnvMany` predicate, `overrideAware` equal to `usesOverride` for every valid setup; goldens unchanged; existing tests pass |

## Tests (for the builder)

**packages/shared** (`test/setup-ssh-many.test.ts`; extend its `many(n, method)` helper with per-part `imageVar`)
- Validation: parts with and without `imageVar` give `[]` for ship, build-on-server and registry, with `set_image_var` as
  the switch. `write_override` with any line, and `set_image_var` with none, are refused (existing messages).
  `env_backup` is accepted when only a part has a line. `worker-image` / `''` give `"worker": the settings line ... is
  not a valid name`. App and worker both `APP_IMAGE` gives `"worker" uses the settings line APP_IMAGE, which "app"
  already uses`, and the same for two parts. A part with a line on `this_computer` is refused. A stored setup without
  any `imageVar` parses unchanged.
- Change the existing test that expects `/settings line DEMO_IMAGE is not used/` (GWP-193/217) so it expects acceptance.
- Script, mixed (app line + worker line + cron override) × {ship, build-on-server, registry}: `bash -n` passes. The
  script has `IMAGE_VAR_2`, the pairs in `remoteState`, `record_previous` then `record_switch_state` before `SWITCHED=1`,
  one `switch_many 2 ...` naming the cron pair, `RESTARTED=1` before the real `compose_up_remote_many 0`, and an `on_exit`
  with `restore_switch_state`. Every `# step` block has a dry-run branch. There is no `down`/`rm -f` of containers/`-v`/`prune`,
  and `.env` never appears with `cat`/`echo`/`printf` of its content.
- All parts with lines: no override pair in `switch_many` (the file is removed).
- `describeSetupStep` `set_image_var` (many) names the variables and the override parts. Single texts are unchanged.
- awk unit tests: run the `switch_many` and `restore_switch_state` awk programs (extract them from the compiled text or
  export them as constants like `ENV_VALUE_AWK`) against a `.env` with comments, blank lines, `export WORKER_IMAGE=...`,
  CRLF lines, a duplicate key, a quoted value, a key that is a prefix of another (`APP_IMAGE` vs `APP_IMAGE_TAG`), and a
  missing key. After switch + restore the file is byte-identical, apart from a final newline that was missing.
- New goldens `methods/copy-envvar-many.sh`, `build-on-server-envvar-many.sh`, `registry-envvar-many.sh`. Every existing
  golden and the compile snapshot are unchanged.

**apps/runner** (`test/generated-methods-many.test.ts`, the same `world()` pattern)
- Fake docker (additive, documented in its header): `effective_image` resolves `${VAR}` / `${VAR:-default}` from
  `<dir of the first -f file>/.env`.
- The compose file in the world: `app: image: ${DEMO_IMAGE}`, `worker: image: ${WORKER_IMAGE}`, `cron: image: demo-cron:old`.
  The `.env` has a comment, an unrelated `SECRET=...` line, `export WORKER_IMAGE=...` and CRLF on one line.
- (a) Each method, happy path: `DEMO_IMAGE` and `WORKER_IMAGE` lines hold the new tags, cron is named in the override,
  every container runs its new tag, the other lines are byte-identical, and the log has no `SECRET` value.
- (b) `exited-worker` after the restart: `.env` is byte-identical to before, the override is gone (or back to its
  earlier content in the b2 variant with an earlier override), all three run their old images, and the last `AOM:` names
  `worker`.
- (c) The switch fails mid-way (a fake switch that makes the server's `mv` of the override fail, or a read-only override
  path): `.env` is unchanged, no container was recreated, and exit ≠ 0.
- (d) A failure before the restart with `rollback: false` (no health URL): the files are still restored.
- (e) Release rollback: COMMIT, COMMIT2, COMMIT again. The lines hold the COMMIT tags again, and other lines are unchanged.
- (f) Transition: start from a GWP-193 state (an override naming app and worker), then deploy with both lines set. The
  override is removed, both run the new tags from `.env`, and a failure in that deploy restores the old override exactly.
- Regression: `generated-methods.test.ts` (incl. single `.env` path), `generated-direct.test.ts`,
  `own-script-wrapper.test.ts` and the GWP-193/217 cases unchanged.

**apps/server**: the preview / `needsV2` test from section 4.

**apps/web**
- `answers`: ssh + parts + app `imageVar` + worker `imageVar` gives `app.imageVar`, `alsoRebuild[worker].imageVar`,
  `set_image_var` and `env_backup`. App without a line + worker with one gives `set_image_var`. No line gives
  `write_override` (as before). Round trip `answersFromEnv(buildEnv(a))` keeps every part's `imageVar`. Local hosting
  drops part lines. `imageVarOfService` picks `WORKER_IMAGE` from `image: ${WORKER_IMAGE:-x}` and ignores a variable that
  is not in `.env`.
- `env-build-settings.test.tsx`: the per-part select shows for ssh (all three methods) and not for local. It sets,
  clears (back to the override) and reloads the value, and shows the duplicate error naming the part. Update the GWP-193
  test that expected `imageVar` to be dropped when parts are ticked.
- `EnvironmentCard`: a parts setup is not movable, with the new message.

**Left for testers** (do not run here): one end-to-end ship and rollback of a two-part stack that pins both images in
`.env`, against the throwaway sshd of `e2e/tests/deploy-setup-journey.spec.ts`, comparing `.env` before and after (a new
spec or case is the tester's). No existing E2E spec checks the removed refusal text or the old hint wording, so no
existing spec needs a change. The tester confirms this with a search for `is no longer changed` and `is not used` under
`e2e/`.
