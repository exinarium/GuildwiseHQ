# Server (ssh) environments: a secret-safe channel (stdin) for build-on-server build arguments

Backlog item: 9558d0da-a52f-4ef9-82b3-1b7e1745529f. Follow-up to GWP-95. Built on top of GWP-193 (several rebuilt services
on ssh), which has now landed.

> **Revision 1 (after GWP-193 landed).** The design was checked against the landed GWP-193 code. Assumptions 1, 3, 4 and 5
> hold. Assumption 2 does not: GWP-193 builds on the server with **one remote call per service**
> (`sshBuildServerUnit`, one call per unit inside the `build_image_server` step), not one call for all services. So the
> design now uses **per-unit feeds and per-unit read lists** (§2a-2c). Two other things the landed code changes:
> `hasBuildSettings(env)` is now also true for `alsoRebuild` alone, so it can no longer be the gate (§2, "Gate"), and
> `earlierScriptsOf` must not produce an "earlier" build-on-server script (§2e). See "Assumptions about GWP-193" at the end.

## The question

A server (ssh) environment that builds on the server (`ship_source_ssh` + `build_image_server`) cannot use build settings
today. The reason is that the generated script's `remote()` puts everything on the ssh command line, and a secret there
would show up in the process list on both ends. We need a channel that carries build argument values (secret and plain) to
the server and hands them to the image build without any value ever appearing on a command line, in the compiled script,
the logs, the report, the preview or a file left behind. Once that channel exists, the validation rule that refuses these
setups is lifted.

## Findings

### Where things live (checked in the code, not just the graph)

| Concern | Code |
| --- | --- |
| `remote()`, `rsh`, `rquote`, `REMOTE_PRE` | **In the generated script**, not in the runner: `packages/shared/src/delivery/setup-compile.ts` `sshHelpers()` (line ~798, unchanged by GWP-193). The script runs on the deploying computer and calls `ssh` itself. |
| ssh program and options | `AOM_DEPLOY_SSH` (from `apps/runner/src/delivery/deploy-keys.ts` `deploySsh` / `sshArgsFor`, e.g. `ssh -F <managed config>`) plus the fixed `SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes)` in the script. |
| Secret values at deploy time | `apps/runner/src/delivery/exec.ts`: `secretsFor` resolves the recipe's `secrets` names (refuses `missing_secret:NAME` before anything runs), `registerSecret` on every value, `scriptEnv` exports them under their own names into the **script's environment**, `runScript` redacts every output line before the log, the tail and the server. The script's stdin is `ignore`. |
| Recipe secrets from build arguments | `setup-compile.ts` `secretsOf` → `buildSecretNames(env)` (setup.ts ~762) already covers `app.build` and `alsoRebuild[].build`, whatever the hosting. |
| Units and private names | `buildUnits(env)` (setup-compile.ts ~241): unit 1 is the app (`$SERVICE`/`$TAG`), then `alsoRebuild` as 2, 3, ... (`$SERVICE_2`/`$TAG_2`). `baVar(u, j)` = `AOM_BA_${u.n}_${j+1}`. |
| The rule to lift | `packages/shared/src/delivery/setup.ts` `validateBuildShape` lines ~750-756: `(a.build \|\| extraBuild) && !build_image_local` → for `build_on_server` "Build settings on a server need the image to be built on this computer (a secret cannot be sent to the server safely) ...". GWP-193 already extended it to `alsoRebuild[].build`. |
| Build on the server today | One service: `sshStep` case `build_image_server` (~1488). Several services: `sshStepMany` case `build_image_server` (~1632) → `sshBuildServerUnit(u, i, env)` (~1578) **per unit**: one `remote` call each, `|| die 'step N, service X: the server could not build it; nothing was switched'`. Each writes `$tmpd/build.yml` (image + context only) and runs `dc ... -f build.yml build "$svc" </dev/null`. `u.build` is ignored. |
| Build command shown | `buildCommandLines` (~308) gives `build_image_server` lines with `undefined` build: one line for one service, one per unit for several. |
| Preview | `apps/server/src/delivery/setup.ts` `previewSetup` compiles through `compileSetup` (so the lifted rule is enough), adds the `secret_not_set` warning for every `buildSecretNames` (hosting-independent) and `buildCommands` from `buildCommandLines`. No server change is needed beyond what `buildCommandLines` returns. |
| UI | `apps/web/src/components/environments/BuildSettings.tsx` line 207: `allowSecret = !(server && answers.method === 'build_on_server')`. |
| Earlier-script recognition | `earlierScriptsOf` (~1979): for any ssh env with `app.build` (and no `copy_runner_release`) it compiles `sshScript(..., { exportedBuildArgs: true })`. |
| `apps/runner/src/delivery/connect.ts` `remoteCommand`, `move.ts` | Used by probes and agent moves, **not by deploys**. Not touched. |

### Facts that shape the design

1. **No runner change is needed.** The secret values are already in the deploy script's environment (`scriptEnv`), and
   every line of output is already redacted. The channel lives entirely in the compiled script: the script pipes the
   values into the ssh client's stdin. The ssh argv the runner and the script build (`AOM_DEPLOY_SSH`, `SSH_OPTS`, the
   host, the remote command string) does not change and carries no value. Old runners run the new script as they are.
2. **Today build-on-server takes no build settings at all**, not even plain arguments or a target (the rule rejects any
   `build`). So "non-secret build arguments keep working as today" applies to this computer and to `build_image_local`.
   For build-on-server this card adds targets, plain arguments and secret arguments together, through one channel.
3. **`remote()` deliberately keeps the remote stdin empty** (`</dev/null`) so that a docker command cannot swallow the
   script. The new channel keeps that property: the remote script reads the values **first**, then runs `exec </dev/null`,
   and every docker command keeps its own `</dev/null`.
4. **bash builtins do not exec.** `builtin printf '%s\0' "$SECRET"` on the deploying computer and `IFS= read -r -d ''` plus
   `export` on the server never create a process whose argv holds the value. A pipeline's left side is a forked subshell
   with the parent's argv (the script path), not the value.
5. **Compose fills `${AOM_BA_n_m}` from the environment** (GWP-95 finding 6) and does not re-interpolate the substituted
   value. The build override on the server can therefore hold only fixed tokens (`NAME: "${AOM_BA_1_2}"`). No file the
   deploy writes ever holds a value.
6. **Compose hands build args to the engine without a command line**: compose v2 calls BuildKit as a library, and in Bake
   mode (`COMPOSE_BAKE`) it pipes the build definition to `docker buildx bake` over stdin. Compose v1 sends them through
   the Docker API. This is the same path the local build and `build_image_local` already use.
7. **Secret values can span several lines** (SELF-HOSTING.md: `AOM_RUNNER_RELEASE_PUBKEY` may be "the whole `.pub`
   text"). The framing has to be binary-safe for everything except NUL, and an environment value cannot contain NUL.
8. **The server already needs bash and base64** (`remote()` runs `bash -c "$(printf %s <b64> | base64 -d)"`). The design
   needs no new tool on either side.

## Options compared

### Channel to the server

| Option | Value on a command line | File on the server | New tools | Verdict |
| --- | --- | --- | --- | --- |
| C1. Values in the remote script (as today's argv) | Yes (base64 on argv is plain to read) | No | No | No (the problem) |
| C2. `ssh -o SendEnv` / `SetEnv` | `SetEnv` puts the value on argv; `SendEnv` needs `AcceptEnv` in the server's sshd_config | No | Server config change | No |
| C3. `scp`/`sftp` a values file, read it, delete it | No | Yes, for the length of the build; left behind on a kill -9 or a lost connection | No | No |
| **C4. ssh stdin, NUL-separated values, read by the remote script before anything else** | **No** | **No** | **No** | **Chosen** (the channel the backlog item names) |

### Framing on stdin

| Option | Multi-line values | Truncation detected | Verdict |
| --- | --- | --- | --- |
| One value per line | No | Partly | No |
| base64 per line | Yes | Yes | Needs `base64` in a pipe on both ends. Works, but has more moving parts. |
| **`printf '%s\0'` / `read -r -d ''`** | **Yes (exact bytes)** | **Yes (`read` fails at EOF before the NUL)** | **Chosen** |

### How the server hands the value to the build

| Option | Dockerfile change | Value in a file during or after the build | Verdict |
| --- | --- | --- | --- |
| S1. BuildKit secret mount (`--mount=type=secret`) from an owner-only temp file | Yes: `RUN --mount=type=secret,id=...`. A different feature from "build argument" | Temp file for the build | No: it changes what a build argument is, and the AC test image checks an `ARG` |
| S2. `--build-arg NAME=value` | No | No, but **on argv** | No |
| **S3. Export `AOM_BA_n_m` in the remote bash and add a build override with `args: {NAME: "${AOM_BA_n_m}"}`** | **No** | **No (the override holds only tokens)** | **Chosen**: the same mechanism as this computer and `build_image_local` |

### One feed for all services, or one per service (revision 1)

GWP-193 compiles one remote call per rebuilt service, each with its own `|| die` naming the service. Two ways to carry the
values:

| Option | Change to GWP-193's structure | Failure message | Verdict |
| --- | --- | --- | --- |
| Merge the per-unit calls into one remote call with one feed | Rewrites GWP-193's step; its tests and messages move | One message for all services | No |
| **One feed per unit (`send_build_args_<n>`), each remote call reads only its own `AOM_BA_<n>_*`** | **None: units without `build` keep GWP-193's exact lines** | **Per service, as GWP-193** | **Chosen** |

## Recommendation and design

### 1. Validation (`packages/shared/src/delivery/setup.ts`)

In `validateBuildShape`, the end of the ssh branch becomes:

```ts
const extraBuild = (a.alsoRebuild ?? []).some((x) => !!x.build);
if (
  (a.build || extraBuild) &&
  method !== 'build_on_server' &&
  !e.steps.some((s) => s.kind === 'build_image_local')
)
  out.push('Build settings need a step that builds the image on this computer.');
```

- Remove the "a secret cannot be sent to the server safely" message.
- The GWP-193 rules above it (`alsoRebuild` with `registry`, `imageVar` with `alsoRebuild`) stay as they are.
- `reservedNameIssues` is unchanged. `AOM_BA_` is already reserved, so a user argument cannot clash with the private names
  on the server either.
- `describeSetupStep('build_image_server')` (optional, plain words): when some unit has `build`, add "with its build
  settings; argument values travel over the ssh connection and are never written on the server".

### 2. Compiler (`packages/shared/src/delivery/setup-compile.ts`)

**Gate (revised).** `hasBuildSettings(env)` is now true for `alsoRebuild` alone, so it must **not** be the gate: GWP-193's
several-services build-on-server scripts without any `build` would move. Use a new helper:

```ts
/** A build-on-server ssh environment where at least one rebuilt service has build settings (target or arguments). */
const serverBuildSettings = (env: SetupEnv): boolean =>
  env.hosting === 'ssh' && updateMethodOf(env) === 'build_on_server' && buildUnits(env).some((u) => !!u.build);
```

**Rule:** an environment where `serverBuildSettings(env)` is false must compile **byte-identical** to today (same approval
hash). Within a gated env, a unit **without** `build` also keeps its exact current lines (`sshBuildServerUnit` for several
services; today's single-service case lines). Do not change existing shared lines. The existing snapshots of this computer,
`build_image_local` and GWP-193's `setup-ssh-many.test.ts` must not move.

#### 2a. Local helpers: one value feed per unit with arguments

Emitted once in `sshScript`, after `sshGuard(env)` and the existing override-writer block (line ~1225), when
`serverBuildSettings(env)`. One function per unit **that has arguments** (`u.build?.args?.length`):

```bash
# the build argument values for the server: they travel on the ssh connection's input (NUL-separated), never on a command
# line or in a file. printf is the shell's own (no program is started with the value).
send_build_args_1() {
  builtin printf '%s\0' 'own-key' "${UAT_RUNNER_PUBKEY:-}"
}
send_build_args_2() {
  builtin printf '%s\0' "${VIDEO_TOKEN:-}"
}
```

- Generate each from `u.build.args` in argument order. The remote read list of that unit (2c) is generated from the same
  list with `baVar(u, j)`, so the two cannot drift. Write one TS helper that returns both, e.g.
  `serverArgFeed(u) => { fn: \`send_build_args_${u.n}\`, values: string[] /* shell words */, names: string[] /* AOM_BA_n_m */ }`.
- A literal becomes `shq(value)`, a secret becomes `"${SECRET:-}"` (as `overrideWriter`'s exports do). Use the `sh` tag as
  `overrideWriter` does for the `${...}` text.
- A unit with only a target (no arguments) gets no feed and uses plain `remote` (2c).

#### 2b. Local helper: `remote_fed`

Emitted in the same block (once, when at least one unit has arguments). **Not** in `sshHelpers()`, which every ssh script
shares:

```bash
# like remote, but the server's input carries what the named feed prints (and nothing else); the script still travels
# as an argument, base64, and holds no value
remote_fed() {
  local feed=$1 b64; shift
  b64="$({ printf '%s\n' "$REMOTE_PRE"; cat; } | base64 | tr -d '\n')"
  "$feed" | rsh "bash -c \"\$(printf %s $b64 | base64 -d)\" aom-remote$(rquote "$@")"
}
```

- It mirrors today's `remote()` exactly (GWP-193 did not change it), except for the first argument (a compile-time function
  name, never user text) and the stdin.
- Same `rsh`, so the same `AOM_DEPLOY_SSH`, `SSH_OPTS`, `StrictHostKeyChecking=yes` and `9>&-`. The ssh hardening is
  untouched.
- `set -o pipefail` is on. The remote side reads every value before it can exit (2c), so `printf` never gets SIGPIPE on a
  successful path. On a failed connection or remote, the pipeline fails and the `|| die` fires.

#### 2c. Step `build_image_server`, per unit (revised)

Applies to both the one-service case in `sshStep` and `sshStepMany` (which today maps units to `sshBuildServerUnit`). For a
unit **with** `build`, emit `sshBuildServerUnitArgs(u, i, env, cmds)` instead of `sshBuildServerUnit`; for a unit
without `build`, keep `sshBuildServerUnit` exactly. In the one-service case with `app.build`, emit
`sshBuildServerUnitArgs(unit 1, ...)` instead of today's lines (and add the `|| die` there, as the several-services form
has it).

```bash
# (inside "# step 3: the server builds app, video-worker"; this block for each unit that has build settings)
if [ "$DRY_RUN" = 1 ]; then
  would 'build video-worker: docker compose -f /srv/app/docker-compose.yml -f <build override> build video-worker (on the server) (target runtime; build arguments TOKEN=****)'
  # then GWP-193's sshBuildServerUnit lines verbatim: with $DRY_RUN = 1 that remote call only runs "config -q"; no value is sent
  remote "$APP_DIR" "$COMPOSE_FILE" "$SERVICE_2" "$TAG_2" "$SRC_DEST" "$DRY_RUN" "" <<'AOM_REMOTE' || die '...'
  ...
  AOM_REMOTE
else
  remote_fed send_build_args_2 "$APP_DIR" "$COMPOSE_FILE" "$SERVICE_2" "$TAG_2" "$SRC_DEST" "${COMPOSE_PROJECT:-}" <<'AOM_REMOTE' || die 'step 3, service video-worker: the server could not build it; nothing was switched'
set -eu
dir=$1; file=$2; svc=$3; tag=$4; ctx=$5; proj=$6
# 1. the build argument values, first and only from the input; then the input is closed for everything else
for v in AOM_BA_2_1; do
  IFS= read -r -d '' val || { echo "AOM: the build settings of $svc did not arrive completely; nothing was built" >&2; exit 61; }
  export "$v=$val"
done
unset val v
exec </dev/null
cd "$dir"
pa=(-f "$file"); [ -z "$proj" ] || pa=(-p "$proj" -f "$file")
if docker image inspect "$tag" >/dev/null 2>&1; then echo "image $tag already exists on the server" >&2; exit 0; fi
# 2. a private folder for the build override (it holds only ${AOM_BA_n_m} tokens, never a value)
umask 077
tmpd=$(mktemp -d "${TMPDIR:-/tmp}/aom-build.XXXXXX")
trap 'rm -rf -- "$tmpd"' EXIT
trap 'exit 129' HUP; trap 'exit 143' TERM; trap 'exit 130' INT
{
  printf 'services:\n  %s:\n    image: "%s"\n    build:\n      context: "%s"\n' "$svc" "$tag" "$ctx"
  printf '      target: "%s"\n' 'runtime'
  printf '      args:\n'
  printf '        %s: "${%s}"\n' 'TOKEN' 'AOM_BA_2_1'
} > "$tmpd/build.yml"
dc "${pa[@]}" -f "$tmpd/build.yml" build "$svc" </dev/null
AOM_REMOTE
fi
```

- A unit with a target but **no arguments**: the same `else` body without the read block and without `exec </dev/null`
  (plain `remote` already gives `</dev/null`), called with `remote` instead of `remote_fed`.
- The read block is the **first** thing after `set -eu` and the argument line: before `cd`, before the "image already
  exists" early `exit 0`, before anything that can fail. That keeps SIGPIPE off the success path.
- `$proj` comes as `"${COMPOSE_PROJECT:-}"` (empty when unset), matching GWP-193's `""` form. Service, tag, context and
  project reach the remote script as `rquote`d arguments, as today. Target and argument names are `shq`'d compile-time
  tokens (strict regexes on top).

Notes for the builder:

- **Secret checks before anything changes:** in `sshScript`, right after the feed block and **before the first step**,
  emit `secretChecks(u, buildStepNo)` for every unit, wrapped in `if [ "$DRY_RUN" != 1 ]; then ... fi`
  (`buildStepNo` = index of `build_image_server` + 1). The message stays as today: "step 3, service app: the build argument
  X needs the secret Y, which is not set on this computer; nothing was changed". It names the secret, never a value. With
  several services, `die` also sets `FAIL_MSG`; `SWITCHED` is 0, so the guard rolls nothing back. The runner's
  `missing_secret:Y` refusal (before the script starts) stays the first line of defence: it already applies, because
  `secretsOf` covers these names.
- **Values only as private names.** On the server, `AOM_BA_n_m` cannot be a user argument name (reserved), so a value can
  never set `PATH`, `DOCKER_HOST`, `COMPOSE_*` or the tag/context.
- **Build all, then switch:** unchanged. Every unit's build call sits in the `build_image_server` step. Each has `|| die`
  and runs before `write_override` / the switch step sets `SWITCHED=1`. A short stream (`exit 61`) or a failed build
  stops the deploy with nothing switched, and with several services no service is half-switched (GWP-193's rule).
- **The temp folder** is created with `umask 077` and `mktemp -d`, and removed by the EXIT trap. HUP/TERM/INT turn into
  exits so the trap also runs when the connection drops. It never holds a value, so even a kill -9 leaves nothing secret
  behind. Do **not** use the `aom-deploy.` prefix: `TEMP_OVERRIDE_CASE_PATTERNS` accepts it as a `config_files` entry, and
  a build-only override must not become one.
- **`compose_run` on build-on-server** runs the image that was already built, with no build, so it needs no values.
  Leave it unchanged.
- **Never `set -x`**, and never `say`/`echo` a variable that holds a value. The only lines that mention arguments come
  from `buildCommandLines` (masked).

#### 2d. `buildCommandLines`

Both `build_image_server` branches already return the right lines (one, or one per unit). Only pass the build instead of
`undefined`:

- several services (~331): `line(u.service, \`docker compose -f ${a.composeFile} -f <build override> build ${u.service} (on the server)\`, u.build)`
- one service (~353): the same with `a.build`.

Without build settings this gives exactly today's lines (`argsShown(undefined)` is `[]`, the target is `null`). The preview's
`buildCommands` and the dry-run `would` lines both come from here, with secrets as `****`.

#### 2e. `earlierScriptsOf` (new in revision 1)

It returns an "earlier" variant for every ssh env with `app.build` (no `copy_runner_release`). A build-on-server env with
build settings could never be compiled before this card, so it has no earlier script. Add, before the last line:

```ts
if (updateMethodOf(env) === 'build_on_server') return [];
```

(otherwise it returns a near-copy of the current script compiled with `exportedBuildArgs`, a false "earlier version").

### 3. Server (`apps/server/src/delivery/setup.ts`)

No code change is needed. `previewSetup` passes once the rule is lifted. `secret_not_set` already covers these names, and
`buildCommands` comes from 2d. Add a preview test (see Tests).

### 4. Runner

No change. Do not touch `deploy-keys.ts`, `connect.ts`, `move.ts` or `exec.ts`. The redaction of the log, the tail and the
report already covers every registered secret value (a second line of defence; the design never prints a value).

### 5. Web (`apps/web/src/components/environments/BuildSettings.tsx`)

Line 207: `allowSecret` becomes `true` (or is removed with its prop). Remove the matching assertion in
`apps/web/src/test/env-build-settings.test.tsx` and add a test that a secret row is offered for **Build it on the server**
(app and an other part). Check `answers.ts` `buildEnv` for any code that drops build settings when the method is
build-on-server, and keep them.

### 6. Docs (`docs/USER-GUIDE.md`, build settings section)

- Build settings, including secrets, now work for **Build it on the server**, for the app and for every other part rebuilt.
- The values travel over the ssh connection's input. They are never on a command line, in a file on the server, in the
  scripts, the log or the record.
- The server needs bash (as it already does).
- An environment that changes to use this needs a new try and approval (its script changes).
- The Docker note from Risk 1: a build argument used in a `RUN` of the final stage is recorded by Docker in the image
  history, and that is true wherever the image is built.

## Risks

1. **Docker itself keeps build-argument values (inherent, not new).** When a Dockerfile uses an `ARG` in a `RUN` of the
   final stage, Docker writes `NAME=value` into the image history (`docker history`). BuildKit's build history store
   records the build's arguments. This already happens for this computer and for `build_image_local`, and it is what
   "build argument" means in Docker. The AC "no file containing it remains" is met for everything this deploy creates.
   The tester should check Guildwise's files (temp folders, the override, the source copy), not Docker's internal stores.
   Real secrecy against image readers needs BuildKit secret mounts (option S1; backlog suggestion filed).
2. **Process environment.** On the server the values live in the environment of the remote bash and of `docker compose`.
   `/proc/<pid>/environ` shows them only to the same user and root, who already control Docker on that server. Values are
   not in argv. Same exposure as the local build today.
3. **ssh ControlMaster / user ssh config.** With multiplexing, stdin is still forwarded over the channel. No ssh option
   changes.
4. **A remote that exits without reading** makes `printf` hit SIGPIPE, and pipefail fails the step. That fails loudly and
   nothing leaks. Keep "read first" as the first remote action, and test it.
5. **Byte stability.** Any change to shared lines changes every ssh environment's approval hash. Run the existing
   snapshot tests unchanged, including GWP-193's `setup-ssh-many.test.ts`. The gate is `serverBuildSettings`, not
   `hasBuildSettings`.
6. **Per-unit feeds** send each unit's values in its own ssh session: N services with arguments mean N feeds. This is the
   same number of connections GWP-193 already opens.

## Acceptance criteria → design

| AC | Design |
| --- | --- |
| ssh + build-on-server + secret passes validation and preview | §1 rule lifted, §3 preview compiles, §5 UI offers secrets |
| Value never in ssh argv, remote command string, compiled script, log, report, preview | §2a/2b: the value exists only in the env and on the stdin pipe. The script holds only names (`"${SECRET:-}"`). The remote command string is the base64 script plus `rquote`d names, tags and paths. Preview/dry run come from `buildCommandLines` (`****`). Runner redaction as a second line. Marker tests 2-4 |
| Not in the build command's process list on the server; no file left after success or failure | §2c: `read`/`export` builtins, compose gets args via env→API/stdin. The override holds only tokens, in an owner-only temp folder removed by the trap (also on HUP/TERM/INT). See Risk 1 for Docker's own stores |
| Image receives the value | §2c override `args: NAME: "${AOM_BA_n_m}"`. Unit test 4 with a fake docker; tester's test image with `ARG` + `RUN test "$NAME" = marker` |
| Missing secret stops before the build, naming the secret | Runner `missing_secret:NAME` (unchanged) + pre-step `secretChecks` + remote `exit 61` if the stream is short |
| Non-secret args and `build_image_local` unchanged | Gate `serverBuildSettings`; units without `build` keep `sshBuildServerUnit`; snapshots unchanged |
| Several rebuilt services each get their own secrets | Per-unit feed `send_build_args_<n>` and per-unit read list `AOM_BA_<n>_*`, one remote call per unit (GWP-193's structure) |
| Backlog id kept | In this report and on the card |

## Tests (for the builder; integration/E2E is the tester's)

`packages/shared/test/setup-build-settings.test.ts` and/or `setup-ssh-many.test.ts` (or a new
`setup-ssh-build-args.test.ts`), using marker `MARKER_9f3c` as the secret value and a literal containing `'`, `$` and
spaces:

1. Validation: an ssh build-on-server env with `app.build.args: [{name:'A', secret:'S1'}, {name:'B', value:"x 'y' $z"}]`
   and a target parses with no issue; the same with `alsoRebuild[0].build` holding a secret `S2`. Build-on-server with no
   build step still works. The "a secret cannot be sent" message is gone. `ship` without `build_image_local` and with build
   settings is still refused.
2. Compiled script: it passes `bash -n`. It contains `S1` only as `"${S1:-}"` and never the marker. It contains
   `send_build_args_1`, `remote_fed` and `read -r -d ''`. It does **not** contain `--build-arg`. A unit without `build`
   inside it is compiled with GWP-193's exact `sshBuildServerUnit` lines.
3. `buildCommandLines` for that env: one line per unit, the secret as `****`, the literal in full, `(on the server)`.
   Without build settings, the lines are identical to today's.
4. **Behavioural, with fakes (no network, no real docker)**: write the compiled script to `$TMPDIR` and run it with bash
   and env `S1=MARKER_9f3c`, `AOM_DEPLOY_SSH=<fake-ssh>`, `AOM_DEPLOY_HOST=srv`, `AOM_DEPLOY_COMMIT=<sha>`,
   `AOM_DEPLOY_CHECKOUT=<git repo>`, and a `PATH` with a fake `docker` and `git` first. GWP-193's
   `setup-ssh-many.test.ts` already drives the several-services script against a fake docker and ssh: extend that harness.
   - `fake-ssh` appends its full argv (NUL-joined) to `argv.log`, then runs `bash -c "$last"` with its stdin.
   - `fake docker` appends argv to `docker.log`. For `compose ... build`, it copies the `-f` override files to
     `overrides/` and dumps `AOM_BA_*` from its env to `env.log`. `image inspect` fails; `info`/`version` succeed.
   - Assert: the marker is in **no** line of `argv.log` or `docker.log`, in no copied override, not in stdout/stderr. It
     **is** in `env.log` under `AOM_BA_1_1`. The override maps `A` to `${AOM_BA_1_1}`. No `aom-build.*` folder remains.
   - The fake docker fails the build: non-zero exit, the message names the service, no `aom-build.*` folder remains,
     nothing switched (no `write_override` call reached the server).
   - Two units, each with its own secret (`S1`, `S2`): `AOM_BA_1_1` gets S1's value in unit 1's build, `AOM_BA_2_1` gets
     S2's value in unit 2's build, and unit 1's build env has no `AOM_BA_2_*` (each call reads only its own).
   - A short stream (a fake ssh that closes stdin): the step fails with "did not arrive completely", nothing switched.
5. Missing secret: run with `S1` unset and `DRY_RUN=0`. It exits before any fake-ssh build call; the message contains
   `S1` and "nothing was changed".
6. Byte stability: existing snapshots of this computer, `build_image_local`, build-on-server without build settings, and
   GWP-193's several-services build-on-server without any `build` are unchanged (`compiledHash` equal).
7. `earlierScriptsOf` returns `[]` for a build-on-server env with build settings.
8. `apps/server` preview test: the env previews `ok: true`, `buildCommands` holds `****`, `secret_not_set` appears while
   S1 is not held.
9. Web: `BuildSettings` offers **Secret** for build-on-server.

Left to the tester (integration, real ssh host): a test image whose Dockerfile has `ARG A` and
`RUN test "$A" = "$MARKER"`, deployed through build-on-server. Assert the marker is absent from the deploy log and record,
from `ps -eo args` sampled on the server during the build where possible, and from `find /tmp -newer ...` after a success
and after a forced failure. Then two services, each with its own secret. Regression: `build_image_local` with secrets, and
build-on-server without build settings.

## Assumptions about GWP-193 (checked after it landed)

1. **Holds.** `buildUnits(env)` covers every rebuilt service (app = 1, `alsoRebuild` = 2, 3, ...) and `baVar` gives
   `AOM_BA_<n>_<m>`, the same numbering as on this computer.
2. **Did not hold.** GWP-193 builds every service inside the `build_image_server` step before any switch, but with **one
   remote call per service** (`sshBuildServerUnit`). Revised: per-unit feeds `send_build_args_<n>`, `remote_fed` takes
   the feed name, each remote call reads only its own `AOM_BA_<n>_*` (§2a-2c). Also revised as a consequence: the gate is
   `serverBuildSettings` because `hasBuildSettings` now includes `alsoRebuild` alone (§2), and `earlierScriptsOf` skips
   build-on-server (§2e).
3. **Holds.** GWP-193 adds no build arguments to build-on-server (`buildCommandLines` passes `undefined`, the remote
   override has image + context only) and extends the refusal to `alsoRebuild[].build`. This card lifts that refusal.
4. **Holds.** `sshHelpers()`/`remote()` are unchanged since before GWP-95 (`git log -L`). `remote_fed` mirrors it.
5. **Holds.** Build-all-then-switch and the `SWITCHED` guard are kept (`sshGuardMany`; `write_override` sets
   `SWITCHED=1` after every build). Each per-unit build call has `|| die` and runs before it.

## Size

About 150-200 changed lines in `setup-compile.ts`/`setup.ts`/web, plus 200-300 lines of tests and docs. It is
security-sensitive (secret handling in generated shell). Recorded as large.
