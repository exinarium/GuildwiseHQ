# GWP-478: one-shot compose services (migrate / init jobs) in the companion set

## Question

Since the companion change, a "this computer" deploy also starts the other services of the compose file and then
checks that each of them runs. A one-time service (a database migration or an init job that exits when it is done)
is in the default companion set, so every deploy treats it as missing, starts it again and then fails with
"the companion migrate is not running after it was started". How do we keep one-shot services out of the default set,
accept a one-shot that finished with exit code 0, and still fail (naming the service and the code) when one the
deploy starts exits with an error, without touching long-running companions?

## Findings (code on `development`, fbadafd6)

1. **The generated script** (`packages/shared/src/delivery/setup-compile.ts`)
   - `companionFunctions()` (line ~867) writes `svc_running` (`dc ps -q` + `docker inspect {{.State.Running}}`),
     `find_missing_companions` and `no_companion_missing`.
   - Without a saved list the loop is `for s in $(dc config --services)`: every service outside a profile, so a
     `migrate` with `restart: "no"` is in the default set.
   - `svc_running` uses `dc ps -q`, which lists only running containers. An exited migrate has no id, so it is always
     "missing".
   - `localTail()` (line ~937) starts the missing ones with `dc up -d --no-build --no-deps`, then requires
     `svc_running` for each one. A migrate that exits straight away fails this check every time.
   - `no_companion_missing` is part of the "already deployed" shortcut (line ~643), so an exited migrate also blocks the
     shortcut, and every deploy does the whole update again.
   - The failure reason in the deploy report is the last `AOM: ` line on stderr (`apps/runner/src/delivery/exec.ts`
     ~538), which `die` writes. A `die` message that names the service and the exit code is enough to "name the
     service and the code" in the report.
   - Today the script never prints container logs (for the app or for companions).
2. **Saved settings** (`packages/shared/src/delivery/setup.ts` ~388): `compose_up_local.companions` is optional.
   *Absent* means "every service outside a profile", and it is decided **on the target at deploy time** by
   `dc config --services`. The web writes a list only after the user changes a checkbox
   (`answers.ts` `withCompanions`). So most existing environments have no list, and their default set can only be
   corrected inside the script.
3. **Probe model**: `ProbeComposeServiceSchema` (`packages/shared/src/delivery/probe.ts` ~80) has no `restart` and no
   `depends_on`. `parseComposeStructure` (`apps/runner/src/delivery/probe.ts` ~199) builds each service from an explicit
   field list and drops both. It reads the file with `parseYamlLimited` (the `yaml` package, YAML 1.2 core schema, so an
   unquoted `restart: no` arrives as the string `"no"`).
4. **Web default**: `CompanionServices.tsx` `isOn(name, profiled)` = `chosen ? chosen.includes(name) : !profiled`.
   The `toggle` handler builds the new explicit list from the same default.
5. **Server**: `apps/server/src/delivery/setup.ts` `buildSettingsLint` (~562) only checks that the listed names exist in
   the compose file. It does not compute a default set. **No server change is needed.**
6. **Earlier scripts**: `earlierScriptsOf()` (~2570) recognises scripts that an earlier release of the generator wrote,
   so a generator change shows "an improved version is available" and not "edited by hand"
   (`apps/server/src/delivery/recipes.ts` ~234). Today it returns the no-companions variant, and only for local
   environments without a list. Any change to the local script must add the current (strict companion) script as an
   earlier variant, for environments **with and without** a list.
7. **What `docker compose config` prints** (checked here with Compose v5.8.1 on a sample file). The output is
   normalised: indented 2 spaces, `restart: "no"` always quoted, `depends_on` always in long form with
   `condition:` (a short-form list becomes `condition: service_started`). A block scalar under `environment:`
   (`X: |` followed by `restart: no`) is indented deeper than the service keys:

   ```yaml
   services:
     app:
       depends_on:
         migrate:
           condition: service_completed_successfully
           required: true
     migrate:
       restart: "no"
     proxy:
       restart: unless-stopped
       depends_on:
         app:
           condition: service_started
   ```
8. **Container state does not give the signal.** `HostConfig.RestartPolicy.Name` is `""` or `"no"` both for
   `restart: "no"` and for a missing restart key, so `docker inspect` cannot tell them apart. "Exited with code 0" on
   its own is not a signal either: `docker stop` on nginx or caddy usually leaves exit code 0, so a rule based on exit
   code alone would stop restarting a stopped proxy, which breaks the companion case. The signal must come from the
   compose configuration.

## Options

### Where the one-shot flag is computed (planner question 3)

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Script, at deploy time, from `dc config` | awk over the normalised `dc config` output gives the one-shot names | Works for environments with **no saved list** (most of them), sees the merged file (overrides, `extends`, interpolation) the deploy really uses, no setup.json change, no migration | A small awk parser in the script (tested in a bash spawn, like the shortcut test) |
| B. Compile time, from setup.json | The web stores a `oneShot` list (or the compiler reads the probe) | Simple script | The compiler only sees setup.json; environments without a list stay broken until re-saved (needs a migration, which the constraints forbid); the probe can be out of date |
| C. Both | The probe feeds the UI default; the script decides at deploy time | The UI shows the right default, and the deploy is right for every saved shape | Two readers of the same rule (only the UI one is advisory) |

**Choice: C.** The script (A) is the only authority for the deploy. The probe fields only drive the checkbox default
in the web. If the two disagree (an old runner without the new fields, or a compose file edited after the probe), the
deploy is still correct: an explicitly listed one-shot is accepted when it has exited 0 (see below).

`docker compose config --format json` was not chosen: there is no JSON tool we can rely on (no `jq` or python on the
target), and parsing JSON with sed is worse than parsing the normalised YAML.

### A one-shot the deploy starts (planner questions 1 and 2)

| Option | Behaviour | Verdict |
|---|---|---|
| Re-run on every deploy | `up -d` each time, wait, require exit 0 | Assumes migrations are idempotent, and a second deploy does work it did not need. Also blocks the "already deployed" shortcut. Rejected |
| **Run until it has succeeded once** | A one-shot counts as present when its newest container has `exited` with code 0. Otherwise (no container, never started, still running, or an earlier non-zero exit) it is "missing": `up -d --no-build --no-deps` starts or restarts it, the script waits until it exits, and requires exit code 0 | Same meaning as "start when not running" for long-running companions. A second deploy is a no-op for it. An earlier failure is retried once per deploy. **Chosen** |

The log tail is **not** printed. Requirement 5 asks for it only "if the running check already collects logs for failed
services", and the script does not do that today. Migration logs can also contain connection strings, and the
constraints say no secrets in the output. The `die` message names the service and the code and gives the command to
read the log.

## Design

> Replaced in part by GWP-551 (`GWP-551-card-55-deploy-setup-a-one-time-job-runs-again-wit.md`): a ticked one-time service
> no longer runs "until it has succeeded once" after the app is up; it runs once for each new version, before the app.

### 1. `packages/shared/src/delivery/probe.ts`: model and shared rule

Add to `ProbeComposeServiceSchema`, both optional so stored reports and older runners keep parsing:

```ts
/** `restart:` as written (`no`, `always`, `on-failure[:n]`, `unless-stopped`). */
restart: z.string().max(40).optional(),
/** The services this one waits for, with the `condition:` of the long form (`service_started` for the short form). */
dependsOn: z.array(z.object({ service: Name, condition: z.string().max(60).optional() })).max(20).optional(),
```

Add one exported pure helper next to it (exported from the package index the same way the schema is):

```ts
/**
 * The one-time services of a compose file: `restart: "no"` written out, or a service another one waits for with
 * `condition: service_completed_successfully`. A service without a restart key is NOT one-time.
 */
export function oneShotServiceNames(services: ProbeComposeService[]): Set<string> {
  const out = new Set<string>();
  for (const s of services) if (s.restart === 'no') out.add(s.name);
  for (const s of services)
    for (const d of s.dependsOn ?? []) if (d.condition === 'service_completed_successfully') out.add(d.service);
  return out;
}
```

### 2. `apps/runner/src/delivery/probe.ts`: `parseComposeStructure`

Read the two keys and add them to the pushed service (only when present, like `profiles`):

- `restart`: a string, cut to 40 characters. A YAML 1.1 style boolean `false` becomes `'no'` (defensive; the
  parser is 1.2, so `restart: no` already arrives as the string `'no'`).
- `depends_on`:
  - array form (`[a, b]`) gives `{ service }` items with no condition (compose treats them as `service_started`);
  - object form gives `{ service: key, condition }` when `condition` is a string;
  - keep at most 20 items, names cut to 200 characters.
- No new dependency. `environment:` handling stays as it is.

### 3. `apps/web/src/components/environments/CompanionServices.tsx` (and copy)

- `const oneShot = oneShotServiceNames(stack?.services ?? [])` (computed from **all** services of the stack, because
  the app itself is often the dependant).
- `isOn(name, profiled)` becomes `chosen ? chosen.includes(name) : !profiled && !oneShot.has(name)`. Use the same
  function in `toggle`, so the first click writes a list without the one-shots.
- The label shows ` (runs once)` for a one-shot, as it shows ` (under a profile)`. Add one sentence to the help text:
  "Services that run once and stop (restart "no", or waited for until they complete) are not started unless you tick
  them."
- `answers.ts` `withCompanions` needs no change: no list still means the default, which the script now computes
  without one-shots.

### 4. `packages/shared/src/delivery/setup-compile.ts`: the script

All new shell lives in `companionFunctions()` and the companion block of `localTail()`. Service names still go through
`shq` (explicit list) or `"$s"`. The awk program is a single `shq(...)` word built from a TS constant, so its `'` are
quoted by `shq`.

**a) One-shot detection (once, right after the functions are defined, before the "already deployed" check):**

```bash
# the one-time services of the compose file: restart "no" written out, or one another service waits for with
# condition service_completed_successfully (read from the merged configuration, as docker compose prints it)
ONE_SHOT=" $({ { dc --profile '*' config 2>/dev/null || dc config 2>/dev/null; } | awk <shq(ONE_SHOT_AWK)> | sort -u | tr '\n' ' '; } || true) "
is_one_shot() { case "$ONE_SHOT" in *" $1 "*) return 0 ;; esac; return 1; }
ONESHOT_TIMEOUT=300
```

`ONE_SHOT_AWK` (checked here with mawk on the output above; it prints `migrate`, `init`, `migrate`, and not `db`,
whose block scalar contains `restart: no`, and not `proxy`). The indents are measured, not assumed:

```awk
function ind(s) { match(s, /^ */); return RLENGTH }
function key(s) { sub(/:.*$/, "", s); sub(/^- */, "", s); gsub(/["']/, "", s); return s }
{
  if ($0 ~ /^[ \t]*(#.*)?$/) next
  i = ind($0); l = substr($0, i + 1)
  if (i == 0) { on = (l ~ /^services:[ ]*$/); si = -1; ki = -1; next }
  if (!on) next
  if (si < 0) si = i
  if (i < si) next
  if (i == si) { svc = key(l); dep = 0; next }
  if (ki < 0) ki = i
  if (i < ki) next
  if (i == ki) { dep = (l ~ /^depends_on:/); di = -1; if (l ~ /^restart:[ ]*["']?no["']?[ ]*$/) print svc; next }
  if (!dep) next
  if (di < 0) di = i
  if (i == di) { d = key(l); next }
  if (l ~ /^condition:[ ]*["']?service_completed_successfully["']?[ ]*$/) print d
}
```

If `dc config` fails, `ONE_SHOT` is empty and every service is treated as long-running, which is the current
behaviour. The script already died earlier if the compose file does not validate (line ~589). The trailing
`|| true` inside `$(...)` is required: under `set -euo pipefail` a failed `dc config` would otherwise end the script
at the assignment.

**b) State helpers:**

```bash
# "<status> <exit code>" of the newest container of a service, also a stopped one; nothing when it has none
svc_state() {
  local id
  id="$({ dc --profile '*' ps -a -q "$1" 2>/dev/null || dc ps -a -q "$1" 2>/dev/null; } | head -n 1)" || id=
  [ -n "$id" ] || return 0
  docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id" 2>/dev/null || true
}
# a companion is in place: a one-time service has finished with exit code 0, any other service runs
companion_ok() {
  if is_one_shot "$1"; then [ "$(svc_state "$1")" = "exited 0" ]; else svc_running "$1"; fi
}
```

`svc_running` stays byte-for-byte the same. Long-running services keep exactly the current check.

**c) `find_missing_companions`:**

```bash
find_missing_companions() {
  local s
  missing_cs=()
  for s in $(dc config --services); do          # or: for s in 'caddy' 'migrate'; do  (saved list)
    [ "$s" != "$SERVICE" ] || continue          # + the alsoRebuild services, as today
    is_one_shot "$s" && continue                # ONLY in the default (no saved list) variant
    companion_ok "$s" || missing_cs+=("$s")
  done
}
```

So without a list a one-shot is never started or checked by the deploy (requirements 1 to 3). With a saved list that
names it, it counts as present once it has exited 0, so the second deploy and the shortcut both pass (requirements
6 and 7).

**d) The start-and-check block in `localTail()`:**

```bash
find_missing_companions
if [ "${#missing_cs[@]}" -gt 0 ]; then
  if ! dc up -d --no-build --no-deps "${missing_cs[@]}" </dev/null; then
    die "a companion service did not start (${missing_cs[*]}); see the compose error above"
  fi
  for s in "${missing_cs[@]}"; do
    if is_one_shot "$s"; then
      wait_one_shot "$s"
      say "ran one-time service $s (exit code 0)"
    else
      svc_running "$s" || die "the companion $s is not running after it was started"
      say "started companion $s"
    fi
  done
else
  say "no companion needed starting"
fi
```

with (defined in `companionFunctions`):

```bash
# wait until a one-time service has finished; it must end with exit code 0
wait_one_shot() {
  local st waited=0
  while :; do
    st="$(svc_state "$1")"
    case "$st" in
      '') die "the one-time service $1 has no container after it was started" ;;
      exited\ *|dead\ *) break ;;
    esac
    [ "$waited" -lt "$ONESHOT_TIMEOUT" ] || die "the one-time service $1 did not finish within ${ONESHOT_TIMEOUT}s"
    sleep 2
    waited=$((waited + 2))
  done
  [ "${st##* }" = 0 ] || die "the one-time service $1 failed with exit code ${st##* } (see: docker compose logs $1)"
}
```

- `dc up -d` on an exited container whose configuration has not changed starts the same container again, so a retry
  after an earlier failure works without `rm`. The "no down, no rm, no prune" rule is kept.
- A failure here happens after `SWITCHED=1` and before `FINISHED=1`, so the existing guard puts the previous app version
  back. This is the same as a companion failure today and is intended.
- Use `sleep`, not `timeout`/`docker wait --timeout`: the local target can be macOS, and BSD awk/sleep are fine.
- The dry run is unchanged in shape: `would "start $s (not running)"` becomes
  `is_one_shot "$s" && would "run $s once (it has not finished successfully yet)" || would "start $s (not running)"`
  (write it as an `if`, so `set -e` is not a concern).

**e) Earlier scripts:** add `ScriptVariant.strictCompanions?: boolean` (the companion script as GWP-466 wrote it:
the old `svc_running`-only `find_missing_companions` and the old localTail block, no `ONE_SHOT`). Keep the old lines
behind that flag, not as a copy of the whole function. `earlierScriptsOf` for local environments with an up step
returns:

- with a saved list: `[localScript(setup, env, { strictCompanions: true })]`;
- without one: `[localScript(..., { noCompanions: true }), localScript(..., { strictCompanions: true })]`.

Add a byte-exact fixture `packages/shared/test/fixtures/setup/local-strict-companions-earlier.sh`, generated from
`development` before the change (`git show fbadafd6:packages/shared/test/fixtures/setup/uat.sh` is that script for
FIRST_ADOPTER). Test it like `local-no-companions-earlier.sh`.

### 5. Server

No change. `buildSettingsLint` still accepts a saved one-shot name, because it is a real service of the file.

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| app + proxy + migrate (restart "no" or a completed_successfully dependant), deploy succeeds twice | 4c: without a list migrate is skipped. With a list, `exited 0` counts as present, so the second deploy passes, and the shortcut too |
| migrate not in the default set for a new environment, proxy is | 3 (UI default via `oneShotServiceNames`) + 4c (script default) |
| No restart key and no completed dependant stays in the default set | awk / `oneShotServiceNames` match only `restart: no` and `service_completed_successfully`; tests (c) |
| A one-shot the deploy starts exits non-zero: deploy fails, report names service and code | 4d `wait_one_shot` → `die "the one-time service migrate failed with exit code 1 ..."` = report reason (exec.ts `lastAom`) |
| A one-shot that exited 0 never fails a running check | `companion_ok` / `wait_one_shot` |
| GWP-466 proxy case unchanged | non-one-shot path is the old `svc_running` check, unchanged |
| A saved list with a one-shot still deploys when it exits 0 | 4c explicit list + `companion_ok`; no settings migration (no schema change in setup.json) |
| Unit tests | see below |

## Tests for the builder

- `packages/shared/test/setup-compile.test.ts` (new `describe` next to "compose_up_local starts the companions"):
  - **awk detection in bash** (spawn like `runShortcut`): stub `dc` so that `config` prints the normalised YAML above,
    with extra cases: `restart: always`, `restart: unless-stopped`, no restart key, a block scalar containing
    `restart: no`, and a dependant with `service_completed_successfully`. Expect `ONE_SHOT` to hold exactly the
    one-shots.
  - **find_missing_companions** with stubbed `dc ps -a -q` and `docker inspect` returning `exited 0`, `exited 1`,
    `running`, `true`/`false`:
    - default variant: migrate is never in `missing_cs`;
    - explicit `['caddy','migrate']`: an exited-0 migrate is not missing, an exited-1 one is;
    - a stopped proxy is missing in both variants.
  - **wait_one_shot**: `exited 0` passes; `exited 1` dies with `the one-time service migrate failed with exit code 1`;
    an empty state dies.
  - **String checks**: the shortcut still contains `no_companion_missing`; `svc_running` unchanged; the dry run starts
    nothing.
  - Update the golden `fixtures/setup/uat.sh` and the compile snapshots with `UPDATE_GOLDEN=1`, and review the diff:
    it must only touch the companion parts.
- `packages/shared/test/setup-earlier-scripts.test.ts`: the strict-companions earlier script byte for byte (with and
  without a list). Update the existing "has no earlier script for a this-computer environment that lists its
  companions" test: it now has exactly one (the strict variant).
- `packages/shared` (probe): `oneShotServiceNames` for (a) restart "no", (b) a completed_successfully dependant,
  (c) neither, (d) always / unless-stopped.
- `apps/runner/test/deploy-probe.test.ts`: `parseComposeStructure` on a sample file returns `restart` and
  `dependsOn` (short and long forms) and still drops `environment` values.
- `apps/web/src/test/env-companions.test.tsx`: stack app + caddy + migrate (`restart: 'no'`): migrate unchecked and
  marked "(runs once)", caddy checked. Also: migrate as the target of the app's `service_completed_successfully` is
  unchecked; a service with no restart key is checked; ticking migrate writes `['caddy','migrate']`.
- Manual/integration (for the tester, needs Docker): app + caddy + `migrate` (`busybox sh -c 'exit 0'`, `restart:
  "no"`):
  - deploy twice, both pass;
  - add migrate to the list and set `exit 1`: the deploy fails with "the one-time service migrate failed with exit
    code 1";
  - stop caddy: it is started again; make caddy's command exit: the deploy fails as in GWP-466.

## Risks

- **awk portability**: only POSIX awk features are used (`match`/`RLENGTH`, `sub`, `gsub`). Checked with mawk;
  gawk and BSD awk handle the same. Keep the `'` characters literal inside `shq`; do not use `\047`.
- **Compose output format drift**: the parser does not depend on the indent width, only on "deeper than". If a future
  Compose prints `restart: no` without quotes, it still matches. If the output were ever unparseable, `ONE_SHOT` is
  empty and the behaviour falls back to today's strict behaviour (fails safe for long-running services).
- **Version skew**: an older runner sends no `restart`/`dependsOn`, so the UI shows migrate ticked. The deploy is still
  right (a saved list with migrate passes once it has exited 0).
- **Timeout**: 300 s for a one-shot is a constant (no settings change). A longer migration should be a `compose_run`
  step, which is the intended place for migrations.
- **A first deploy without a list does not run migrate.** This is intended (out of the default set). The app's own
  `depends_on` is not followed (`--no-deps`), as before.
- Size: shared + runner + web, about 250 to 350 changed lines with the tests (risk is already recorded as large).

## Out of scope

- Compose `profiles` beyond what is read today, and swarm `deploy.restart_policy`.
- Showing logs of failed services.
- The ssh (remote) script, which has no companions.
