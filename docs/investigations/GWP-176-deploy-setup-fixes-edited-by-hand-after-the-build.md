# GWP-176: Deploy setup fixes after the build-argument change

Three follow-ups to GWP-113 in the deploy setup. Backlog items:

- R1 `59eeadfd-27e8-4131-95d8-18394cc4d132`: server build-here environments with build settings show as "edited by hand".
- R2 `c487a01c-b04f-47aa-b769-4d94281787bb`: refuse deploy secret names that clash with script, Docker or shell variables.
- R3 `9b7ad3af-9bb1-49d2-b8d2-075ea3cf4a98`: the copy of the signed runner release stays on, hidden, when its checkbox
  becomes unavailable.

Keep all three ids in the commit messages and the PR text.

## Question

1. How should a setup-1.4 script written before the build-argument change (commit `1368411b`) be classed so it reads as
   "an improved version is available" and not as a hand edit? Real hand edits must still be detected.
2. Where do the reserved names apply to every deploy secret, without a second copy of the list?
3. How do we stop the web from sending a `copy_runner_release` step the user can no longer see or untick?

## Findings

### R1: why the false hand edit happens

- `SETUP_GENERATOR` is `setup-1.4` (`packages/shared/src/delivery/setup.ts:18`). GWP-113 did not bump it on purpose (see the
  GWP-113 report). A bump changes the header of every script, so every environment of every project would need a new
  approval.
- `guidedState` (`apps/server/src/delivery/recipes.ts:209`) has two paths:
  - When the generator differs from the current one, it returns `outdated: true` and checks no script.
  - When the generator matches, it compiles the setup and puts every guided environment whose `scripts/<env>.sh` hash
    differs into `handEdited`.

  A setup-1.4 script from before `1368411b` takes the second path, so it lands in `handEdited`.
- GWP-113 changed the script only for **ssh environments that have `app.build`**, in three places in
  `packages/shared/src/delivery/setup-compile.ts`:
  1. `sshScript` (about line 1067) now emits `overrideWriter([buildUnits(env)[0]])` after `sshGuard(env)` when `a.build` is
     set.
  2. `sshBuildCustom` (line 1327) builds through the build override instead of `export NAME=...` plus
     `docker build --build-arg NAME`.
  3. `buildCommandLines` (line 302), ssh `build_image_local` with `b` set: the dry-run `would` line changed.

  No other commit touched the compiler after `1368411b` (checked with `git log`). `copy_runner_release` did not exist
  before, so an environment that has that step can never have an older script.
- What `hand_edited` drives:
  - The lint item `hand_edited` (pushed in `observeRecipe`).
  - The "Custom / Edited by hand" display (`EnvironmentCard.tsx:339`, `model.ts:393`).
  - The Owner-only trial (`requestSetupDryRun`, `apps/server/src/delivery/setup.ts:907`).
  - `currentGeneratedHash` (returns null when any environment is hand-edited).

  All of these read the projection column `delivery_recipes.hand_edited`, which `DeliveryRecipeObserved` writes.
- "Improved version available" in the web: `ProjectEnvironments.tsx:418` shows `ImprovedSteps` when
  `s.improvedAvailable || isOlderGenerator(setup.generator)`. The server sets
  `improvedAvailable = generator !== SETUP_GENERATOR` (`setup.ts:269`). **Update the steps** previews and publishes the
  stored setup again. The new script has a new hash, the recipe is observed again, and the Owner tries it and approves it.
  This is the "new try and approval once" in `docs/USER-GUIDE.md:1674`.
- **The trap: stored rows do not heal on their own.** `observeRecipe` returns early when the observed hash and `present`
  are unchanged (`recipes.ts:249`). Projects that were already observed after the update therefore keep
  `hand_edited = {uat}` until their `delivery/` content changes. A fix only in `guidedState` would not repair existing
  environments. Every vault pull already triggers `recipe.inspect` (`onProjectVaultSynced`, and **Check for changes**).
  Re-recording when the classification changes therefore heals rows on the next sync, with no migration.

### R2: secrets and the reserved list

- `RESERVED_SCRIPT_NAMES`, `RESERVED_NAME_PREFIXES` and `reservedBuildArgReason(name)` live in
  `packages/shared/src/delivery/script-names.ts`, which is already exported from the shared index.
- `reservedNameIssues(e)` (`setup-compile.ts:1598`) checks build-argument names and the secrets that build arguments read.
  It returns early for `mode !== 'guided'`, `runtime === 'direct'` and `ownScript`. `env.secrets` is never checked.
- The recipe exports `secretsOf(env)` = `env.secrets` plus build-argument secrets (`setup-compile.ts:1379`). Every name is
  an exported variable of the deploy script.
- The Secrets panel (`apps/web/src/components/environments/SecretsPanel.tsx`) has no free-text "add". It lists the names
  the recipe names and sets one value per name (**Set NAME**). Secret names come into a setup from the scan proposal, the
  advanced JSON editor and stored setups. So "refuse on the panel" means: for a reserved name, show the reason and do not
  send a value.
- The server route `setDeploySecret` (`apps/server/src/delivery/admin.ts:110`) only checks that the recipe names the secret.

### R3: the hidden release copy

- `releaseCopyPossible(a)` (`answers.ts:430`) checks only the runtime, the hosting and `build_on_server`.
  `releaseCopyUnavailable(a, signedRunner)` (`answers.ts:434`) also checks signing, and the checkbox uses it
  (`BuildSettings.tsx:40`: `on = rr.on && !why`).
- `withReleaseCopy(env, a)` (`answers.ts:446`) uses `releaseCopyPossible`, so it adds the step whenever `rr.on` is true,
  even when the checkbox is disabled and shown unchecked. The server's `signedReleaseLint` then refuses the save with
  `signed_release_unavailable`.
- `buildEnv` is called in exactly one product place: `EnvironmentDialog.tsx:400`. `signedRunner` is computed inline at
  `EnvironmentDialog.tsx:835` for `DockerDetails` only.
- `copyRunnerReleaseLines` needs no change. The server check stays as it is.

## Options and decision

### R1

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Bump `SETUP_GENERATOR` to `setup-1.5` | Every setup becomes "outdated", and every script's header changes, so every environment of every project needs a new approval | Rejected: the card forbids it |
| B. Store a list of known old hashes | Hashes depend on every setting, so a list cannot be built | Not possible |
| C. **Recognise the earlier setup-1.4 output per environment**: compile the environment once more the way the compiler wrote it before the change; if the stored hash matches that, the environment is *older*, not hand-edited | Only ssh environments with `app.build` are affected. Real edits still match neither version | **Chosen** |

Option C keeps a small, frozen copy of the old lines (about 30 lines) in the compiler, used only for comparison and never
written. A golden fixture made with the real pre-change compiler shows that the copy matches the old bytes exactly.

### R2

| Option | Verdict |
| --- | --- |
| Check `env.secrets` of guided environments only | Leaves `PATH`, `LD_*` and `DOCKER_HOST` open for hand-written environments. The panel cannot tell modes apart without new DTO fields |
| **Check every `env.secrets` name of every environment in the setup (guided and custom) with the same function; the panel refuses every reserved name** | **Chosen**. It matches the card ("ALL env.secrets names"): one rule, one list, one reason. Stored setups still load (the check runs after parsing). They are reported and refused on save until the secret is renamed, which is what the constraints ask for |

There is no server-side refusal in `setDeploySecret`. It is not asked for, and a recipe without a `setup.json` would lose a
working secret. It is listed as a possible follow-up only.

### R3

| Option | Verdict |
| --- | --- |
| Clear `runnerRelease.on` when the option becomes unavailable | Loses the user's choice. When signing is turned on again, they must tick it again |
| **`releaseCopyPossible` takes `signedRunner` and uses `releaseCopyUnavailable`; `buildEnv` gets `signedRunner` from the dialog** | **Chosen**. The answer is kept but has no effect while unavailable. What the checkbox shows equals what is saved. When signing is back, the copy works again with no click |

## Design

### R1: older-generator recognition (shared + server)

**1. Shared compiler** (`packages/shared/src/delivery/setup-compile.ts`): add one exported function.

```ts
/**
 * The scripts this generator wrote for the environment in an earlier release, before build arguments of a server build
 * moved into the build override. Only used to tell "an improved version is available" from a hand edit; never written.
 * Empty when the environment's script did not change.
 */
export function earlierScriptsOf(setup: DeliverySetup, env: SetupEnv): string[] {
  if (env.mode !== 'guided' || env.runtime === 'direct' || env.ownScript) return [];
  if (env.hosting !== 'ssh' || !env.app.build) return [];
  if (env.steps.some((s) => s.kind === 'copy_runner_release')) return []; // that step came with the new script
  return [sshScript(setup, env, { exportedBuildArgs: true })];
}
```

Thread an internal option `{ exportedBuildArgs?: boolean }` (any clear name, with no card ids in code):
`sshScript(setup, env, opts)` → `sshStep(s, i, env, opts)` → `sshBuildCustom(i, env, opts)`. With the option set:

- `sshScript` does **not** emit `['', ...overrideWriter([buildUnits(env)[0]])]`.
- `sshBuildCustom` returns the pre-change lines. This is the exact old body from `git show 1368411b^:packages/shared/src/delivery/setup-compile.ts`:

```ts
const flags = [
  ...(b?.target ? [`--target ${shq(b.target)}`] : []),
  ...(b?.args ?? []).map((x) => `--build-arg ${x.name}`),
];
return [
  'elif [ "$DRY_RUN" = 1 ]; then',
  ...earlierSshBuildLines(env).map((c) => `  would ${shq(c)}`),
  'else',
  ...secretChecks(u, stepNo).map((l) => `  ${l}`),
  '  (',
  ...(b?.args ?? []).map((x) =>
    isSecretArg(x) ? sh`    export ${x.name}="@{${x.secret}:-}"` : `    export ${x.name}=${shq(x.value)}`,
  ),
  `    docker build -t "$TAG" ${flags.join(' ')} "$CHECKOUT"`,
  `  ) || die ${shq(`step ${stepNo}, service ${u.service}: the build failed (${b?.target ? `target ${b.target}` : 'no target'}); nothing was switched`)}`,
  'fi',
];
```

- The old dry-run text: the old `buildCommandLines` ssh `build_image_local` branch with `b` set. Note that `--target` is
  **not** quoted here, unlike in the script:

```ts
const flags = [...(b?.target ? [`--target ${b.target}`] : []), ...(b?.args ?? []).map((x) => `--build-arg ${x.name}`)];
const command = `docker build -t ${a.registry ? `${a.registry}/` : ''}${a.imageName}:<version>${flags.map((f) => ` ${f}`).join('')} <the approved version>`;
// text = commandText(a.service, command, b?.target ?? null, argsShown(b))  — same helper `line()` uses
```

Keep the public `buildCommandLines` unchanged. The preview and the current script keep using it. Put the old variant
in a private helper (for example `earlierSshBuildLines(env): string[]`) next to it.

Also add `opts.skipNameChecks?: boolean` to `compileSetup`. When it is true, skip the `reservedNameIssues` loop. This is
needed because R2 makes more stored setups fail to compile. `guidedState` classifies what is on disk, and it must not stop
detecting hand edits because a name became reserved (constraint: "do not weaken hand-edit detection").

**2. Server `guidedState`** (`apps/server/src/delivery/recipes.ts:209`):

```ts
const compiled = compileSetup(parsed.data, { skipNameChecks: true });
if (!compiled.ok) return { setup: parsed.data, handEdited: [], outdated: false };
const handEdited: string[] = [];
let older = false;
for (const e of parsed.data.environments) {
  if (e.mode !== 'guided') continue;
  const path = `scripts/${e.name}.sh`;
  const want = compiled.files.find((f) => f.path === path);
  const have = files.find((f) => f.path === path);
  if (want && have && sha256Hex(want.content) === have.sha256) continue;
  if (have && earlierScriptsOf(parsed.data, e).some((s) => sha256Hex(s) === have.sha256)) { older = true; continue; }
  handEdited.push(e.name);
}
return { setup: parsed.data, handEdited, outdated: older };
```

Pass the setup with `generator: SETUP_GENERATOR` to `earlierScriptsOf`. It already equals that value on this path. The
`compileSetup` header uses the constant anyway.

**3. `observeRecipe`: heal stored rows.** Compute `guided` **before** the "same content again" early return. Return early
only when the hash and `present` are unchanged **and** the classification is unchanged:

```ts
const sameClass =
  sameSet((cur.hand_edited ?? []) as string[], guided.handEdited) &&
  ((cur.lint ?? []) as LintItem[]).some((l) => l.code === 'generator_outdated') === guided.outdated;
```

When only the classification changed (same hash):

- record the `DeliveryRecipeObserved` again with `vaultCommit: cur.observed_commit ?? inspected.vaultCommit`. This keeps
  the commit pinned to the one first seen for that hash, as the comment above the early return says.
- do **not** raise the desk notice again: nothing new needs approval.

Status and drift are unaffected, because the hash is the same. Keep the `reset_hash` early return as it is. Lint stays as
today: one `generator_outdated` warning when `guided.outdated`, and no `hand_edited` item for those environments.

**4. `getSetupState`** (`apps/server/src/delivery/setup.ts:269`):

```ts
improvedAvailable:
  parsedSetup.success &&
  (parsedSetup.data.generator !== SETUP_GENERATOR ||
    ((recipe?.lint ?? []) as LintItem[]).some((l) => l.code === 'generator_outdated')),
```

This needs no migration and no DTO change. `handEdited` already comes from the row, so the trial check
(`requestSetupDryRun`) and `currentGeneratedHash` follow by themselves.

**5. Web.** No product change is needed: `ImprovedSteps` shows when `improvedAvailable`, and the environment card shows
guided because `handEdited` is empty. Add an MSW scenario (`apps/web/src/mocks/env-store.ts`,
`handlers-deploy-setup.ts`) or extend the `improved` one, so that a current-generator setup with an ssh build-here
environment has `improved: true` and `handEdited: []`.

After **Update the steps**:

1. The current script is written.
2. The observed hash changes.
3. `guidedState` finds a match, so the environment is neither hand-edited nor older.
4. `generator_outdated` is gone, so `improvedAvailable` is false.
5. Try and approve once.

That is AC R1-4.

### R2: reserved secret names (shared + web)

**`reservedNameIssues`** (`setup-compile.ts:1598`): keep the build-argument part and its early return as they are. Add a
secrets part that runs for **every** environment before that return:

```ts
export function reservedNameIssues(e: SetupEnv): string[] {
  const fromArgs = new Set(buildSecretNames(e)); // already reported with the build argument that reads it
  const out = e.secrets
    .filter((n) => !fromArgs.has(n))
    .flatMap((n) => {
      const why = reservedBuildArgReason(n);
      return why ? [`${e.name}: the secret ${n} cannot be used: ${why}. Rename the secret.`] : [];
    });
  if (e.mode !== 'guided' || e.runtime === 'direct' || e.ownScript) return out;
  // ... existing build-argument loop appends to out ...
  return out;
}
```

- `buildSecretNames` is already imported. For custom environments, `app.build` is normally absent. Guard
  `e.app` if the type allows it.
- The reason function stays the single source. Optionally, export a neutral alias
  `export const reservedScriptNameReason = reservedBuildArgReason;` from `script-names.ts`, and update its doc comment to
  "a build argument, or any deploy secret". Do not copy the list anywhere.
- `compileSetup` already calls it for every environment, so preview, publish and draft refusals follow (`invalid_setup`,
  with the issue text). `guidedState` passes `skipNameChecks` (see R1).

**Secrets panel** (`apps/web/src/components/environments/SecretsPanel.tsx`): for each name,
`const reserved = reservedBuildArgReason(n)` (import from `@aom/shared`, as `BuildSettings.tsx` does).

- When it is set, show the field error `The secret ${n} cannot be used: ${reserved}. Rename it in the environment's setup.`
  Use `TextInput error=` and `data-testid="deploy-secret-reserved-${n}"` on the message, or the `error` prop if
  `TextInput` renders its own test id.
- Disable **Set {n}** (`disabled={!!reserved || ...}`) and guard the `onClick`, so no value is ever sealed or sent.
- Keep the row visible: nothing is hidden or deleted.
- Non-reserved names behave exactly as before.

**Docs** (`docs/USER-GUIDE.md:1674`, **Names that cannot be used**): add one sentence: "The same goes for every secret
an environment names: saving is refused with a message that names the secret and why, and the Secrets panel does not set
a value for such a name; rename it in the environment."

### R3: release copy (web only)

`apps/web/src/components/environments/answers.ts`:

```ts
/** Can this environment copy the signed runner release? Docker, built on this computer, for a place that takes only signed runners. */
export const releaseCopyPossible = (
  a: Pick<Answers, 'runtime' | 'hosting' | 'method' | 'targetName'>,
  signedRunner: boolean,
): boolean => a.runtime !== 'native' && releaseCopyUnavailable(a, signedRunner) === null;

function withReleaseCopy(env: SetupEnv, a: Answers, signedRunner: boolean): SetupEnv {
  if (!a.runnerRelease?.on || !releaseCopyPossible(a, signedRunner)) return env;
  ...unchanged
}

export function buildEnv(a: Answers, homeDir?: string, opts: { signedRunner?: boolean } = {}): SetupEnv {
  ...
  : withReleaseCopy(withBuildSettings(env, a), a, opts.signedRunner === true);
}
```

If `signedRunner` is missing, the copy is dropped. That is safe: the server would refuse the copy anyway.

`EnvironmentDialog.tsx`: compute the value once, for example:

```ts
const signedRunner =
  s.targets.find((t) => t.name.toLowerCase() === answers.targetName.toLowerCase())?.signing?.required === true;
```

- Pass it as the third argument at line 400, and add it to the `useMemo` dependencies.
- Reuse the same constant for the `DockerDetails` prop at line 835, so the checkbox and the saved environment use one
  value.
- Leave `answers.runnerRelease` as it is. The choice comes back when signing is turned on again.

`RunnerReleaseCopy` (`BuildSettings.tsx`) needs no change: it already shows `on = rr.on && !why`. `answersFromEnv` keeps
reading the step back. Then the first save after the place stops requiring signing drops it, which is the intended fix.

Update the existing `buildEnv(...)` calls in `apps/web/src/test/env-runner-release.test.tsx` that expect the step, so they
pass `{ signedRunner: true }`.

## Files to change

| Area | File | Change |
| --- | --- | --- |
| R1, R2 | `packages/shared/src/delivery/setup-compile.ts` | `earlierScriptsOf`, internal `exportedBuildArgs` option, `compileSetup` `skipNameChecks`, secrets in `reservedNameIssues` |
| R1, R2 | `packages/shared/src/delivery/index.ts` (if needed) | export `earlierScriptsOf` (check how `setup-compile` is re-exported) |
| R2 | `packages/shared/src/delivery/script-names.ts` | doc comment (optional neutral alias); list unchanged |
| R1 | `apps/server/src/delivery/recipes.ts` | `guidedState` older-vs-hand-edited; `observeRecipe` re-records on a classification change (keeps commit, no desk notice) |
| R1 | `apps/server/src/delivery/setup.ts` | `improvedAvailable` also from the stored `generator_outdated` lint |
| R1 | `apps/web/src/mocks/env-store.ts`, `handlers-deploy-setup.ts` | scenario for the older build-here environment |
| R2 | `apps/web/src/components/environments/SecretsPanel.tsx` | reserved reason + disabled Set |
| R3 | `apps/web/src/components/environments/answers.ts`, `EnvironmentDialog.tsx` | `releaseCopyPossible(a, signedRunner)`, `buildEnv` option, one `signedRunner` value |
| Docs | `docs/USER-GUIDE.md` (4.27, line 1674) | secrets sentence; re-approval sentence names **Update the steps** |

No migration, no DTO change, no runner change, no change to `signedReleaseLint` or `copyRunnerReleaseLines`, and no
change in Guildwise-Cloud.

## Tests

**Shared (vitest, `packages/shared/test/`)**

- **Golden of the real old output.** Write `packages/shared/test/fixtures/setup/ssh-build-args-earlier.sh` with the
  pre-change compiler for the `CLOUD` build fixture used in `setup-build-settings.test.ts` (ssh, `build_image_local`,
  target `runtime`, one plain and one secret argument). One way:
  1. Run `git show 1368411b^:packages/shared/src/delivery/setup-compile.ts` into a temporary file next to the current
     one. Its relative imports resolve against the current `setup.ts`, which is a superset.
  2. Run it once and save `scripts/production.sh`.
  3. Delete the temporary file before committing.

  Test: `earlierScriptsOf(setup, env)` equals that file byte for byte.
- `earlierScriptsOf` is `[]` for: this-computer environments, ssh without `app.build`, environments with
  `copy_runner_release`, direct runtime, own script and custom mode.
- `reservedNameIssues` / `compileSetup`:
  - `env.secrets` with `DOCKER_HOST`, `COMPOSE_FILE` and `TAG` gives one issue each, naming the secret and the reason
    text from `reservedBuildArgReason`.
  - `API_TOKEN` passes.
  - A custom environment with `PATH` is refused too.
  - A build-argument secret that is also in `env.secrets` is reported once.
  - The existing GWP-113 build-argument cases still pass.
  - `compileSetup(..., { skipNameChecks: true })` compiles such a setup.

**Server**

- New pure test (for example `apps/server/test/guided-state.test.ts`, no database, like
  `setup-signed-release-lint.test.ts`):
  - The golden earlier script for that environment gives `handEdited: []` and `outdated: true`.
  - The same script with one changed line gives `handEdited: ['production']`.
  - The current output gives neither.
  - The current output for an unaffected environment next to an older one gives no hand edit for either.
- `apps/server/test/delivery-setup.test.ts` (database-backed; for the tester/CI, not run in the build shift), under
  "hand-edited scripts and the dry run":
  - An observed older script: `improvedAvailable` is true, `handEdited` is empty, there is no `hand_edited` lint, and an
    Admin's `requestSetupDryRun` is not refused as hand-written.
  - A row first stored as `hand_edited`, then re-inspected with the same hash, is reclassified, and `observed_commit` is
    kept.
  - A real edit stays `hand_edited`, and the Owner-only trial refuses an Admin.

**Web (vitest + testing-library)**

- `apps/web/src/test/env-runner-release.test.tsx`:
  - `buildEnv(ticked, undefined, { signedRunner: false })` has no `copy_runner_release` step.
  - With `{ signedRunner: true }`, it has the step.
  - With `hosting: 'ssh'` and `method: 'build_on_server'`, there is no step even when signed.
  - The dialog flow: tick with a signed place, switch to an unsigned place or another target, and save. The built env
    has no step. Switch back and the step is present.
- SecretsPanel test:
  - A recipe naming `DOCKER_HOST` shows the reserved reason, the **Set** button is disabled, and no request is sent.
  - `API_TOKEN` saves as before.
- Environments page, mocked older scenario: shows "An improved version of these steps is available", not "Edited by hand".

Leave all E2E suites to the tester. No existing E2E spec needs a change.

## Acceptance criteria mapping

| AC | Design |
| --- | --- |
| R1: older env shown as improved, not hand-edited | `earlierScriptsOf` match → `outdated` → `generator_outdated` lint → `improvedAvailable`; `handEdited` empty |
| R1: no hand-edit lint; an Admin can try it | no `hand_edited` lint item; `requestSetupDryRun` reads the healed `hand_edited` column |
| R1: real edits still hand_edited, Owner-only | neither hash matches → `handEdited`; the trial check is unchanged |
| R1: current after the one re-approval | **Update the steps** writes the current script → hashes match → neither |
| R2: compile refuses reserved secrets with name + reason | the secrets part of `reservedNameIssues`, in `compileSetup` |
| R2: panel refuses with the same reason; normal names save | `SecretsPanel` uses `reservedBuildArgReason` and disables **Set** |
| R2: build-argument checks unchanged, one list | the existing loop is kept; only `script-names.ts` holds names |
| R3: unsigned place / other target → save succeeds, no step | `releaseCopyPossible(a, signedRunner)` in `withReleaseCopy` |
| R3: checkbox state equals what is saved; works again when signed | one `signedRunner` value for both; `runnerRelease.on` kept |
| R3: a signed place with the box ticked still adds the step | unchanged path when `signedRunner` is true |
| Backlog ids kept | commit and PR text name all three ids |

## Risks

- **The old-lines copy drifts from the real old output.** The golden fixture from the real pre-change compiler guards
  this. If it does not match, the environment stays "edited by hand", which is today's behaviour, never worse.
- **A future compiler change to ssh build scripts.** `earlierScriptsOf` is the place to add another earlier variant. Its
  doc comment should say so.
- **Re-recording on the same hash.** This happens only when the classification changes, so it is one extra event per
  affected project, once. It keeps the first `observed_commit` and raises no desk notice. Replay is safe because the
  classification is in the event payload.
- **Setups that already hold a reserved secret name** (for example `HOST` or `TAG`) are refused on their next save until
  renamed. This is intended and stated in the docs. Their stored files keep working, and classification is unaffected
  (`skipNameChecks`).
- **Custom (hand-written) environments are now also checked for secret names.** The reason text speaks of "the deploy
  script", which fits them well enough. If the owner prefers to exempt them, drop the custom part. That is a one-line
  change.
- **Follow-up, not in scope:** a server refusal of reserved names in `setDeploySecret`.
