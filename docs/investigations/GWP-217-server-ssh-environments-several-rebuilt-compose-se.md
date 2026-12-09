# Server (ssh) environments: several rebuilt compose services with the registry method

Backlog item: 7cad8fbb-381c-4ecf-b32e-e5bb90604e76 (follow-up to GWP-193, section "B. Registry method with several services"
of `docs/investigations/GWP-193-server-ssh-environments-ship-switch-and-roll-back.md`). Part 1 of GWP-212; part 2
(per-service `.env` image lines, `AlsoRebuild.imageVar`) is GWP-218 and stays refused here.

## The question

GWP-193 made several rebuilt compose services (`app.alsoRebuild`) work on ssh servers with **Build here and copy it** and
**Build it on the server**, switched together through `docker-compose.guildwise.yml`, and refused the registry method
("... not yet with a registry."). How do we allow the registry method for the same setups (build every image here, push
every image, pull every image on the server, switch all of them together, roll all of them back) while reusing the GWP-193
switch/rollback path and leaving every other combination byte-identical?

## Findings

### Where the refusal and the single-image assumptions sit

| Place | What it does today |
| --- | --- |
| `packages/shared/src/delivery/setup.ts` `validateBuildShape` (~line 740) | `alsoRebuild && method === 'registry'` pushes "Rebuilding several parts on a server works with Build here and copy it, or Build it on the server; not yet with a registry." |
| `setup.ts` `describeSetupStep` (~line 803) | The multi-service block has texts for `build_image_local`, `ship_image_ssh`, `write_override`, `build_image_server`, `compose_up_remote`; `push_image_registry` / `pull_image_ssh` fall through to the single texts ("the new image"). |
| `packages/shared/src/delivery/setup-compile.ts` `sshScript` (~line 1196) | `TAG_n="$IMAGE_n:$SHORT"` for the extras, then `TAG="$REGISTRY/$TAG"` **for the app only**. `overrideWriter(units)` is emitted only when `many && method === 'ship'`. |
| `setup-compile.ts` `sshStepMany` (~line 1708) | No case for `push_image_registry` / `pull_image_ssh`: they fall back to the single `sshStep` code, which pushes/pulls `$TAG` only. |
| `apps/web/src/components/environments/answers.ts` `withBuildSettings` (line 565) | Drops the extras when `hosting === 'ssh' && method === 'registry'`. |
| `answers.ts` `sshSeveralParts` (line 627) | Excludes registry, so a registry setup keeps `imageVar` and the editor never drops it. |
| `apps/web/src/components/environments/BuildSettings.tsx` (lines 216-221) | For ssh + registry shows the note `also-rebuild-registry` instead of the "Also rebuild" checkboxes. |

### What already works for this combination (no change)

- **Switch and rollback.** `write_override` (many), `record_previous`, `write_override_many`, `rollback_override_many`,
  `compose_up_remote_many`, `wait_services_remote`, `sshGuardMany` and the `FAIL_MSG` re-print are independent of how the
  image arrived on the server. They use `$TAG_n`; once `$TAG_n` carries the registry prefix, the override names the
  registry images. `PREVIOUS_n` is what each container ran, so it is on the server whatever it was called.
- **Builds here.** `sshStepMany` `build_image_local` builds every unit through `write_build_override` +
  `docker compose -p guildwise-build ... build "$SERVICE_n"`; the override writes `image: "$TAG_n"`, so the image is built
  directly under its registry name. `buildCommandLines` (multi branch) keys on `build_image_local`, so it already returns
  one line per service for the registry method.
- **State, "already deployed", release lines.** `remoteState` reads `running_n`; the "already deployed" test compares
  `RUNNING_n` with `TAG_n`; `sshTail` prints `released: $SERVICE_n runs $TAG_n`. All correct once `TAG_n` is prefixed.
- **`compose_run`** (many) uses `RUN_TAG="$TAG_n"` of its unit: correct with the prefix.
- **Credentials.** Guildwise never handles registry credentials: `docker push` uses this computer's Docker login and
  `docker pull` the server's (the dialog says "The login is stored on the server, not here."). Nothing in the repo runs
  `docker login`. The multi path keeps it that way, so no credential can reach a log, the card or the ship summary.
- **Runner.** `apps/runner/src` only parses the setup schema (`bundle.ts` `parseSetupText`) and runs the compiled
  script. The schema does not change, so an older runner accepts it; no capability bump (`needsV2` is already true for
  every override/registry ssh setup). The release rollback (`requestRollback`) re-runs the script at the old commit, as
  GWP-193 described.
- **Server.** `previewSetup` and `buildSettingsLint` are generic; `needsV2` already lists `push_image_registry` /
  `pull_image_ssh`.
- **Method choice.** The method radio in `EnvironmentDialog.tsx` (line 710) always offers all three methods; the only
  refusal the user sees is in `BuildSettings.tsx`. `ConnectServer.tsx` is the ssh sign-in method (password / key file /
  panel), not the update method: no change there.

### Facts that shape the design

1. **Byte-identical output for everything else.** The ssh goldens (`packages/shared/test/fixtures/setup/methods/*.sh`,
   including `registry.sh`, `registry-ci.sh`, `copy-many.sh`, `build-on-server-many.sh`, `production.sh`) and the
   compile snapshot must not change. Every new line is behind `sshMany(env)` (and `a.registry`); the single path's
   `units` is `[]`, so lines emitted from `units.slice(1)` vanish there.
2. **Order guarantees all-or-nothing before the switch.** `validateEnvShape` already enforces the registry chain
   `build_image_local → push_image_registry → pull_image_ssh → write_override → compose_up_remote`. If every push runs in
   the push step and every pull in the pull step, any push/pull failure dies with `SWITCHED=0`: `on_exit` does nothing,
   no record file, no override, no restart.
3. **One registry per environment.** `SetupApp.registry` is one host; `AlsoRebuild` has no registry field. The card asks
   for "the same naming rule as `fullImageName`".
4. **The CI variant.** `sshShipEnv({ registryPush: false })` (setup.json only; the web editor always builds and pushes)
   has only `pull_image_ssh`. With extras it means CI must have pushed `<registry>/<imageName_n>:<12-char commit>` for
   every part.
5. **The fake docker** (`apps/runner/test/fixtures/fake-flow-docker.sh`) already supports `push` (records to
   `FAKE_REGISTRY_FILE`) and `pull` (checks that file), plus the global `no-pull` switch. It has no per-image push/pull
   failure. It is shared with E2E (`e2e/tests/deploy-setup-journey.spec.ts`), so changes must be additive. It is not an
   E2E path, so the builder may extend it.

## Options compared

### A. Where the extra images live

| Option | Schema change | Fits the card | Notes |
| --- | --- | --- | --- |
| **A1. One registry per environment: every part is `<app.registry>/<part imageName>:<version>`** | None | Yes ("same naming rule as fullImageName") | One login per side. A namespace goes in the image name (`acme/worker`). |
| A2. Per-part registry (`AlsoRebuild.registry`) | Yes (schema, editor, validation, answers) | Over-scoped | Two logins on each side; no stack seen needs it. |

**Choice: A1.** Name each extra with `fullImageName({ imageName: x.imageName, registry: a.registry })`. In the script that is
`TAG_n="$REGISTRY/$TAG_n"`, the same rule as the app's `TAG="$REGISTRY/$TAG"`.

### B. Push / pull granularity

| Option | All-or-nothing | Names the failing part | Notes |
| --- | --- | --- | --- |
| **B1. Push every image in the push step, pull every image in the pull step, in unit order, each `|| die` naming the part** | Yes (fact 2) | Yes | Same shape as the multi `ship_image_ssh`. |
| B2. Push+pull per part in one loop | Yes, but breaks the validated step order | Yes | Step texts and `describeSetupStep` would no longer match the steps. |
| B3. Parallel pushes | Yes | Harder (interleaved output) | Not worth it for ≤9 images. |

**Choice: B1.** A failed push of part 2 leaves part 1's tag in the registry, and a failed pull of part 2 leaves part 1's
image on the server. Neither is used, and a re-run reuses them (the pull skips an image that is already there). This is
the same as a partial copy with **Build here and copy it**.

### C. Push when the tag already exists

The single path always pushes (no skip). Keep that for every part: `docker push` of an existing identical tag only sends
the manifest. A skip would need `docker manifest inspect` (needs a registry login check and is experimental on older
CLIs). Not worth it.

## Recommendation and design

### 1. Validation (`packages/shared/src/delivery/setup.ts`)

No schema change.

`validateBuildShape`, ssh block: delete the registry refusal. Keep the `imageVar` refusal **unchanged** (requirement 7,
AC 7):

```ts
if (e.hosting === 'ssh') {
  const method = updateMethodOf(e);
  if (a.alsoRebuild && a.imageVar)
    out.push(
      `Several parts on a server are switched together in docker-compose.guildwise.yml next to your compose file, so the settings line ${a.imageVar} is not used: remove it from the setup, or rebuild only the app.`,
    );
  // ... the build-settings check stays as it is
}
```

The existing registry checks in `validateEnvShape` ("Name the registry ...", "A registry address only belongs to the
registry method.", the chain and its order) already apply to the whole environment. Nothing new is needed for the extras:
their `imageName` is validated by `ImageNameSchema`, and the existing "build settings need a step that builds the image on
this computer" rule covers extras with build settings in the CI (pull-only) variant.

`describeSetupStep`: add two cases to the `hosting === 'ssh' && app.alsoRebuild` block (single texts unchanged):

```ts
case 'push_image_registry':
  return `Upload the new images of ${names} to the registry (${env.app.registry ?? 'registry'}), each under its own name. If an upload fails, nothing is switched.`;
case 'pull_image_ssh':
  return `The server downloads the new image of each of ${names} from the registry (each skipped if it is already there). If a download fails, nothing is switched.`;
```

### 2. Script compiler (`packages/shared/src/delivery/setup-compile.ts`)

All changes are in the multi path (`sshMany(env)`), so single scripts stay byte-identical.

#### 2.1 `sshScript`

- Tags: after the existing `...(a.registry ? ['TAG="$REGISTRY/$TAG"'] : [])` add
  `...(a.registry ? units.slice(1).map((u) => `${u.tag}="$REGISTRY/$${u.tag}"`) : [])`. (`units` is `[]` for single.)
  Result for two parts:
  ```bash
  TAG_2="$IMAGE_2:$SHORT"
  TAG="$REGISTRY/$TAG"
  TAG_2="$REGISTRY/$TAG_2"
  ```
- Build override writer: change the condition from `method === 'ship'` to "the setup builds here":
  `many ? (env.steps.some((s) => s.kind === 'build_image_local') ? ['', ...overrideWriter(units)] : []) : ...`.
  For ship, `build_image_local` is always present (validated chain), so `copy-many.sh` is unchanged. Build-on-server
  never has `build_image_local`. The CI registry variant gets no unused writer.

#### 2.2 `sshStepMany`: two new cases

Use the same helpers as `ship_image_ssh` (`units`, `stepNo`, `names`, `dq`). Every `die` happens before `SWITCHED=1`, so
"nothing was switched" is true.

```ts
case 'push_image_registry':
  return [
    ...stepNumberComment(i, `upload the images of ${names} to the registry`),
    ...units.flatMap((u) => [
      'if [ "$DRY_RUN" = 1 ]; then',
      `  would "upload $${u.tag} ($${u.svc}) to the registry $REGISTRY"`,
      'else',
      `  docker push "$${u.tag}" || die "step ${stepNo}, service ${dq(u.service)}: could not upload $${u.tag} to the registry $REGISTRY (is it reachable from this computer, and are you signed in to it?); nothing was switched"`,
      `  say "uploaded ($${u.svc}): $${u.tag}"`,
      'fi',
    ]),
  ];
case 'pull_image_ssh':
  return [
    ...stepNumberComment(i, `the server downloads the images of ${names} from the registry`),
    ...units.flatMap((u) => [
      `if rsh "docker image inspect$(rquote "$${u.tag}")" </dev/null >/dev/null 2>&1; then`,
      `  say "image $${u.tag} is already on the server"`,
      'elif [ "$DRY_RUN" = 1 ]; then',
      `  would "let the server download $${u.tag} ($${u.svc}) from the registry $REGISTRY"`,
      'else',
      `  rsh "docker pull$(rquote "$${u.tag}")" </dev/null || die "step ${stepNo}, service ${dq(u.service)}: the server could not download $${u.tag} from the registry $REGISTRY (is the registry reachable from the server, and does its Docker trust it?); nothing was switched"`,
      `  say "downloaded ($${u.svc}): $${u.tag}"`,
      'fi',
    ]),
  ];
```

The `uploaded (<service>): <image ref>` lines are the ship log that AC 2 asks for (service + pushed reference; no
credential is printed: the reference is `<host>/<name>:<commit>`). `released: $SERVICE_n runs $TAG_n` at the end stays as
it is.

#### 2.3 Unchanged (check only)

`remoteState`, `sshFunctions`/`sshManyFunctions`, `sshGuardMany`, `sshTail`, `buildCommandLines`, `sshBuildUnit`,
`compose_run` (many). The builder confirms in the new golden that the override and `record_previous` carry the registry
tags and that `on_exit` lists every unit.

### 3. Server (`apps/server`)

No product code change. Add one test to `apps/server/test/delivery-setup.test.ts`: preview an ssh registry setup with two
parts. Expect `buildCommands[env]` with two lines (`docker compose -p guildwise-build -f <build override> build <svc>`),
no `issues`, and `needsV2` true.

### 4. Web (`apps/web`)

- `components/environments/answers.ts`
  - `withBuildSettings`: `...(extra.length ? { alsoRebuild: extra } : {})` (drop the registry exclusion).
  - `sshSeveralParts`: `a.hosting === 'ssh' && (a.alsoRebuild ?? []).some((x) => x.service)` (drop
    `a.method !== 'registry'`), and update its doc comment. Then `buildEnv` drops `imageVar` for registry + extras too, so
    the steps are `write_override` without `env_backup` and validation passes. `imageVar` stays in the answers, so
    unticking every part brings the `.env` method back (as for the other methods).
  - `answersFromEnv` already reads `registry` and `alsoRebuild` back. Add a round-trip test, no code.
- `components/environments/BuildSettings.tsx`
  - Remove the `also-rebuild-registry` paragraph and the `!(server && answers.method === 'registry')` guard: the "Also
    rebuild from the approved version" list shows for every method. The `also-rebuild-server-hint` (driven by
    `sshSeveralParts`) then also shows for registry.
  - For registry, show the full reference under each ticked part's Image name: a muted line
    `Uploaded and downloaded as {registry || '<registry>'}/{imageName}:<version>` (test id
    `also-rebuild-ref-<service>`). This makes "the registry settings for all services" visible. No new answer field.
- `EnvironmentDialog.tsx` / `ConnectServer.tsx`: no change (see Findings).

### 5. Runner (`apps/runner`)

No change in `apps/runner/src`. Test harness changes only (section 7).

### 6. Docs

- `docs/USER-GUIDE.md` line ~1700 ("Several parts on a server"): replace "With **Build here and copy it** or **Build it
  on the server** you can tick other parts to rebuild (not with a registry)." with all three methods, and add one
  sentence for the registry: every part's image is built here and uploaded to the same registry as
  `<registry>/<image name>:<version>`, and the server downloads every image before anything changes. If an upload or a
  download fails, nothing is switched and the deploy names the part. Going back needs the earlier images to still be on
  the server or in the registry. With a setup where CI publishes the images (no build here), CI must publish every part's
  image under that name. The login is the Docker login of this computer and of the server, as for one part.
- `docs/investigations/GWP-193-...md` section B: a one-line note that the registry method with several services is now
  designed in this report (done in this commit).

## Risks

- **Golden drift (main risk).** Only `setup-compile.ts` lines behind `sshMany` may change. Run `setup-compile`,
  `setup-methods`, `setup-build-settings`, `setup-ssh-many` and `setup-runner-release` without `UPDATE_GOLDEN`. Only the
  new `methods/registry-many.sh` (and `registry-ci-many.sh` if added) may appear.
- **Release rollback rebuilds and re-pushes.** Going back to commit X builds X's images only if they are no longer here,
  and always pushes. If an image is gone here, the rebuilt image overwrites tag X in the registry with a fresh build of the
  same commit. This is the same as the single registry path today. Documented, not changed.
- **Registry retention.** With the CI variant, going back needs the old tags in the registry or on the server
  (requirement 4). Documented.
- **Timeouts.** N pushes + N pulls. The ssh default `timeoutSec` is 3600, and the user guide already says to cover every
  build and copy.
- **Leftovers after a partial failure.** An already pushed tag (registry) or an already pulled image (server) of an
  earlier part stays. It is not used and is reused by the next run. No cleanup (the server's images are never pruned).
- **GWP-218** edits the same validation block and the multi switch for `imageVar`. Keep the `imageVar` refusal as one
  `if` so 218 can replace it. Do not touch the switch functions here.
- **Fake docker shared with E2E.** New switches only; defaults unchanged.

## Acceptance criteria → design

| AC | Where |
| --- | --- |
| ssh + main + ≥1 alsoRebuild with registry saves; shared validation accepts it | 1 (refusal removed); 4 (`withBuildSettings`, `sshSeveralParts`); shared + server tests |
| Ship builds and pushes one image per part with the release tag; log names each part and its reference | 2.1 (`TAG_n="$REGISTRY/$TAG_n"`, writer), existing many `build_image_local`, 2.2 `push_image_registry` (`uploaded (<svc>): <ref>`) |
| Server pulls every image, switches all through `docker-compose.guildwise.yml`; all run the new tag | 2.2 `pull_image_ssh`; unchanged `write_override` (many) / `compose_up_remote` (many) / `wait_services_remote`; `released:` lines |
| A push or pull failure of any part: nothing switched, previous release runs, error names the part | Fact 2 (order), 2.2 `die "step N, service X: ...; nothing was switched"` before `SWITCHED=1`; `FAIL_MSG` re-print |
| Roll back restores every part's previous tag together | Unchanged `sshGuardMany` (automatic) and release rollback (re-run at the old commit: build skip, push, pull skip, switch all) |
| UI offers the registry method for several parts, no refusal | 4 (`BuildSettings.tsx`: note removed, list shown, reference line) |
| alsoRebuild + imageVar still refused with the existing message | 1 (`imageVar` branch kept verbatim) |
| Single-service registry and multi copy/build-on-server unchanged | Fact 1; all new lines behind `sshMany`/`registry`; goldens unchanged; existing tests pass |

## Tests (for the builder)

**packages/shared** (extend `test/setup-ssh-many.test.ts`; its `many(n, method)` helper gets `'registry'` with
`registry: '192.168.1.11:5000'`):

- Validation: registry + 1 and 2 extras gives `[]`. Change the existing test that expected `/not yet with a registry/` so
  it now expects `[]` for registry. Registry + extras + `imageVar` still gives `/settings line DEMO_IMAGE is not used/`.
  The CI variant (`registryPush: false`) + extras gives `[]`.
- Script, registry × {1, 2} extras: `bash -n` passes. `TAG_n="$REGISTRY/$TAG_n"` for every extra. One `docker push "$TAG_n"`
  per unit, each with a `die` naming the service, and every push before every `docker pull`. One pull per unit with a
  `die` naming the service. All pushes and pulls come before `record_previous` and `SWITCHED=1`. One `write_override_many`
  with every pair. Every block has a dry-run branch. `--no-deps` is on every `up`, with no `down`/`rm`/`-v`/`prune` and no
  `docker login`.
- CI variant + extras: no `docker build`/`compose ... build`/`docker push`/`write_build_override`. One pull per unit.
- `buildCommandLines` registry many: one line per service. `describeSetupStep` many registry texts name every part.
  Single registry texts are unchanged.
- New golden `methods/registry-many.sh` (`script(many(2, 'registry'))`). Every existing golden and the compile snapshot
  are unchanged.

**apps/runner** (extend `test/generated-methods-many.test.ts`; `flow(w, 'registry')` passes
`method: 'registry', registry: '192.168.1.11:5000'`, and the run env sets `FAKE_REGISTRY_FILE=<root>/registry.txt` as
`generated-methods.test.ts` does):

- Fake docker, additive (document in its header comment): `fail-push-<text>` (pushing an image whose name contains
  `<text>` fails, on the side whose state folder has the file) and `fail-pull-<text>` (the same for `pull`). Defaults
  are unchanged.
- (a) Happy path: local calls have `docker push 192.168.1.11:5000/demo-server:<SHORT>` and `.../demo-worker:<SHORT>`.
  Server calls have both pulls. Both containers run the registry tags, the override names both, the
  `.guildwise-previous-before-<SHORT>` file lists `OLD_APP` and `OLD_WORKER`, and the log has `uploaded (worker): ...` and
  `released:` lines.
- (b) `fail-push-demo-worker` (local state): exit ≠ 0 and the last `AOM:` line names `worker`. The server is untouched:
  no pull call, no override, no record file, and both `cid`s and images are unchanged.
- (c) `fail-pull-demo-worker` (server state): the same assertions (the app image may have been pulled; nothing switched).
- (d) `exited-worker` after the switch: both go back to `OLD_*`, and the override is removed (reuses the GWP-193
  assertions).
- (e) Release rollback: COMMIT, COMMIT2, then COMMIT again. Both run the COMMIT registry tags. The third run has no build
  and no pull (images present), and pushes are allowed.
- (f) CI variant: `registry.txt` pre-filled with both tags, then no build/push and both switched. With only the app tag
  in `registry.txt`, nothing is switched and the message names `worker`.
- (g) Dry run: no push, no pull, nothing changed.
- Regression: `generated-methods.test.ts` (single registry cases), `generated-direct.test.ts` and
  `own-script-wrapper.test.ts` unchanged and passing.

**apps/server**: the preview test from section 3.

**apps/web** (`src/test/env-build-settings.test.tsx`): replace "a registry drops the other parts" with: registry +
extras + `imageVar` gives `alsoRebuild` kept, `imageVar` undefined, `write_override`, no `env_backup`, and `registry`
set. Round trip `answersFromEnv(buildEnv(...))` keeps `method`, `registry` and `alsoRebuild`. Component test: with
`method: 'registry'` the `also-rebuild-<svc>` checkbox and `also-rebuild-server-hint` show, `also-rebuild-registry` is
gone, and a ticked part shows `also-rebuild-ref-<svc>` with `<registry>/<image>:<version>`.

**Left for testers**: one real ship and rollback of a two-part stack against the throwaway registry + sshd of
`e2e/tests/deploy-setup-journey.spec.ts` (`FAKE_REAL_REGISTRY`), as a new spec or a new case. No existing E2E spec
references the removed note (`also-rebuild-registry`) or the refusal text, so no existing spec needs a change.
