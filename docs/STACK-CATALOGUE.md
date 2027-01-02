# Stack catalogue

The list of starters a new project can begin from. It lives in one place, `packages/shared/src/stacks/`, and the server,
the web app and the runner all import it. Nothing is copied. The catalogue holds facts and words only: no sign-in, no
secret. The runner creates and starts a starter on the user's computer; the server never does.

The thirteen starters, in order: Next.js (`nextjs`), Astro (`astro`), Vite + React (`vite-react`), SvelteKit
(`sveltekit`), Expo (`expo`), web game as a phone app (`capacitor-web-game`), Django (`django`), FastAPI (`fastapi`), Rails (`rails`), Laravel (`laravel`), .NET web API
(`dotnet-webapi`), Go (`go`) and the empty repository (`empty`).

## How it relates to the toolchain

The catalogue sits one level above the runner's toolchain table (`apps/runner/src/toolchain/stacks.ts`) and feeds it; it
does not replace it. A starter is a framework on a runtime.

- `tools[].tool` is a key of the runner's `TOOLS`; `identify.runtime` is an id of `STACKS`. A runner test fails when one
  does not exist.
- The runner still detects runtimes (`detectStacks`) and still installs dependencies from `StackSpec.deps`. A created
  starter is installed with those same steps.
- `identifyStarters(view)` (`toolchain/detect.ts`) tells which starter a repository was made from, with the declarative
  `identify` rules. It adds to `detectStacks`; it changes nothing there.
- Bringing in existing code (`repo.inspect`, see `RUNNER.md`) uses only these two: `detectStacks` for the runtimes and
  `identifyStarters` for the framework name, accepted only when the starter's `identify.runtime` was also detected. A
  stack added here or in `stacks.ts` is recognised there without other changes. A `StackSpec` with `role: 'support'`
  (Docker, Playwright) adds tools but never makes a repository recognised on its own.
- The tool pins here are the versions the starter was verified with. Where `pins.ts` names the same tool (uv), a runner
  test requires the two to be equal.

## Fields of a starter

| Field | Meaning |
| --- | --- |
| `id` | Stable kebab-case id, unique. One of `STARTER_IDS`. |
| `name`, `tag` | The words on the screen: the name and one line. Use the screen words of GW2-01-SPEC section 4. |
| `why`, `whenNot` | Plain language: when to choose it, when not to. |
| `parts` | What the project consists of, one short line each. |
| `tools` | `{ tool, name, version }`: the runner tool id, the shown name and an exact version (`22.23.5`; no range, no `latest`). Empty only for `empty`. |
| `create.steps` | Argument lists, never a shell string. `run` steps (`argv`, `cwd`: `parent` or `project`, optional `env`) and `write` steps (a file in the project). Placeholders: `{name}` the project folder, `{port}`. Every prompt is answered by flags. |
| `create.pins` | The package versions the steps pin; each must appear in the command (`pkg@1.2.3`, `pkg==1.2.3`, `pkg=1.2.3` or `-v 1.2.3`) or as the exact version in a `package.json` that a `write` step writes (`dependencies` or `devDependencies`). |
| `identify` | `runtime` (a `STACKS` id) and `allOf` rules: `file` (glob; a pattern without `/` matches the file name up to three folders down), `contains` (a file with a text), `dependency` (a name in `package.json`, `pyproject.toml`, `Gemfile`, `composer.json` or `go.mod`; a `pyproject.toml` rule also holds when the name is in `requirements.txt`), `empty`. All rules must hold. |
| `start` | `http` (command, `{port}`, path, status 200, seconds to wait), `process` (still alive after N seconds) or `none` (the empty repository). |
| `addLater` | Optional. The starter may be added to a repository that already exists (`aom starter add`, below). `personal`: top-level folders that belong to that repository; the starter never writes into them (its own placeholder files there are dropped). `keepExisting`: starter files (paths of `write` steps) written only when the repository has none; an existing one is kept as it is. Not allowed on `empty`. Only `capacitor-web-game` sets it: `{ personal: ['game'], keepExisting: ['README.md'] }`. |

`commandText(steps)` writes the create command for a person to read; it is derived from the steps and never stored twice.

## Adding a starter

1. Add the id to `STARTER_IDS` and one object to `STARTERS` in `packages/shared/src/stacks/catalogue.ts`. The order of the two lists must match; the schema checks every entry when the package loads.
2. Use only commands that never wait: `npx --yes`, `npm create --yes`, flags for every question, no install inside the create step when the creator offers a way to skip it (the runner installs dependencies afterwards).
3. Pin every tool and package. Make `identify` rules that match only this starter: the unit tests identify a fixture of every starter and require that no other starter matches.
4. Add a fixture to `packages/shared/test/stack-catalogue.test.ts` and `apps/runner/test/stack-catalogue-runner.test.ts`.
5. If the starter needs a tool or runtime the runner does not know, add it to `stacks.ts` first.
6. Run the real test (below) for the new id.
7. Set `addLater` only when the starter can sit beside files that already exist, and add a case to
   `apps/runner/test/starter-add.test.ts` for it.

## Adding a starter to an existing repository

`aom starter add <starter>` lets the builder of a card have the runner add a starter to the card's worktree. It is how a
project started from an uploaded web game (only `README.md` and `game/` in its first commit) gets the
`capacitor-web-game` app shell: the first card of such a project tells its builder to run
`aom starter add capacitor-web-game`. The builder gives only the starter name: no path, address, command or option.
The target is always the card's worktree as the runner knows it (`apps/runner/src/toolchain/starter-add.ts`).

- Only a starter whose entry sets `addLater` is accepted; any other name, or an unknown one, is refused with the name
  and the reason, and nothing changes.
- The worktree must be clean and on a branch.
- "Already present": a commit reachable from HEAD carries the trailer `Starter: <id>`, or the repository is identified
  as the starter. Then nothing runs and nothing changes.
- The create commands never run in the repository. The runner creates the starter in its own staging folder with the
  same boxed create a new project uses, and takes the files a new project would commit (what the starter's own
  `.gitignore` keeps). Files under a `personal` folder are dropped. A link the starter's tools leave (Capacitor's iOS
  package links into `node_modules`) is copied as a link, as a new project commits it, only when its target is relative
  and stays inside the project, outside `.git`; any other link, or anything that is not a file or a link, stops the run
  before anything is written.
- Every one of those files is checked against the repository before anything is written: missing is added, identical
  bytes are skipped, a `keepExisting` file that exists is kept, anything else (other content, a folder, a symlink on the
  way, a path the repository's `.gitignore` ignores) is a conflict. One conflict stops the run: every conflicting path is
  named and nothing is written. The `write` steps are checked before the staging copy is made, so those conflicts stop
  it before any command runs.
- The files are written without following or replacing anything (`O_EXCL`), added, and committed in one commit whose
  message names the starter, lists the added files by folder and names the kept files. The `personal` folders are
  hashed before and after; any difference, or any failure after the first write, removes exactly what was written and
  puts HEAD and the index back.
- After the commit the runner runs the locked install as for `aom devops install pnpm`; when that is refused or fails
  the answer says so and the commit stays.
- For `capacitor-web-game` the upload's `README.md` is kept, so the starter's README (with the stores notice) is not
  written. The starter's own check looks for that notice in `README.md`, so the builder adds it first, from
  `store-check/rules.json` (`report.notice`); the runner's answer and the first card's note say so. For a project from an
  upload the checks are therefore green after the first card's builder steps, not right after the add commit alone.

## `capacitor-web-game`

A child's game made as a web page becomes an app for iPhone, iPad and Android that works without a network. The files
of the starter are text in `packages/shared/src/stacks/starters/capacitor-web-game/` and become `write` steps; the
native folders come from the pinned Capacitor CLI. How builders work on such a project is in the
[web-game app playbook](WEB-GAME-APP-PLAYBOOK.md), which each project carries as `docs/PLAYBOOK.md`.

| Field | Value |
| --- | --- |
| `tools` | Node.js `24.23.0` (the Capacitor 9 CLI needs Node.js 24; the other starters keep `22.23.5`) and pnpm `12.30.1`. The project also names Node.js in `.nvmrc` and `engines.node`, which the runner reads. |
| `create.steps` | Write every text file (`.gitignore` first, so `node_modules/` and `www/` are never committed), then `pnpm install`, `node scripts/build-web.mjs`, `pnpm exec cap add android`, `pnpm exec cap add ios` and `node scripts/native-defaults.mjs`, all in the project. Every `cap` call runs with `CAP_TELEMETRY_DISABLED=1`. This starter installs inside its create steps, because `cap add` needs the native packages installed. |
| `create.pins` | `@capacitor/core`, `cli`, `android`, `ios` `9.2.1`; `@capacitor/app`, `preferences` `9.0.3`; `@playwright/test` `1.65.0`; `@biomejs/biome` `2.6.6`; all exact in the written `package.json`, each older than the project's `minimumReleaseAge: 1440` (one day). |
| `identify` | runtime `node`; `capacitor.config.json`, the dependency `@capacitor/core` and `game/index.html`. |
| `start` | `node scripts/serve.mjs --build --port {port}` (HTTP 200 on `/`). |

The project a person gets:

- `game/`: the person's own files, kept as made. The build never changes them.
- `shell/`: the app shell that runs in the page: saves mirrored to the device, sound that starts at the first touch and
  stops in the background, safe areas, rotation, the Android back button (a pause screen, never a sudden exit), no
  network and no links out, and the grown-up question, off by default.
- `scripts/`, `tests/e2e/` (browser tests at 390×844, 844×390 and 820×1180), `android/`, `ios/`, `docs/PLAYBOOK.md`.
- `www/` (ignored): the app's pages, assembled from `game/` and `shell/` with the content security policy, and with
  any library the game loaded from the internet replaced by a local copy listed in `vendor.json`.

Children's defaults: no advertising, analytics, sign-in, links out, purchases or data collection. No such package is a
dependency, `scripts/check-defaults.mjs` refuses them and any address left in the shipped files, the Android manifest
has no `INTERNET` permission and no backup, and the grown-up question stays off until a card turns it on.

Store check: `pnpm run check:store` (and the step "Store check" of `pnpm run check`, after Android) runs
`scripts/store-check.mjs` over the built app on Linux without a network. It writes `build/store-check/` (`report.txt`,
`findings.json`, and draft answers for Apple's App Privacy and Google Play's Data safety forms). Its rules, each with
its store rule, source address and read date, are data in `store-check/rules.json` (made from
`store-rules.ts`). The stores decide; passing the check is no promise of acceptance.

`pnpm run check` in the project runs the lint, the shell's unit tests, the web build, the defaults checks, the browser
tests, the Android debug build, the iOS sync (the `ios/` folder must be committed in step) and the iPhone/iPad step,
which reports "waiting for a Mac" on Linux: not a failure and not a pass.

## Re-verifying

The unit tests (`pnpm --filter @aom/shared test`, `pnpm --filter @aom/runner test`) check the schema, the pins, the
order and the identify rules. They do not create anything.

The real test creates and starts every starter in the runner's deps box (stdin closed, a timeout per step, the network
open), checks that the created project is identified as that starter and no other, installs its dependencies, starts it
and waits for its start condition. It needs bubblewrap, the pinned tools (exact versions) and these hosts: the npm,
PyPI, RubyGems, Packagist, NuGet and Go registries, `nodejs.org`, `go.dev`, `github.com` downloads, `releases.astral.sh`.

```
AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts
AOM_STARTERS_ONLY=go,django   # only these ids
AOM_STARTERS_ROOTS=/a:/b      # tool folders (default: the user-space toolchains folder)
```

The web-game starter has its own proof: the invented example game in `apps/runner/test/fixtures/web-game-example/`
(pictures, a sound, saved progress and a library it loads from a CDN) goes through the starter and its whole check. It
needs Node.js 24, the Android SDK with `platforms;android-37` at `ANDROID_HOME`, JDK 21 at `JAVA_HOME` (the Capacitor 9
Android library compiles for Java 21; JDK 17 stops with `invalid source release: 21`) and the npm, Google Maven and Gradle
hosts. Gradle's JVM does not read the `*_proxy` variables: behind a proxy, pass it with `JAVA_TOOL_OPTIONS`.

```
AOM_WEB_GAME_REAL=1 AOM_WEB_GAME_NODE_BIN=/path/to/node-24/bin pnpm --filter @aom/runner exec vitest run test/web-game-real.test.ts
AOM_WEB_GAME_OUT=/some/dir    # keeps the check output, the APK and the screenshots
```

The same file has a second case, "added later": the example game becomes an upload's first commit (`README.md` and
`game/`), the starter is added to a card worktree with the code behind `aom starter add`, and the same check must pass
with an Android debug build, after the first builder's steps (the stores notice in `README.md`, the local library). The
browser tests need `PLAYWRIGHT_BROWSERS_PATH` pointing at a folder with Chrome Headless Shell of the pinned revision. It
also proves that `game/` keeps every byte and that `package.json`, `pnpm-lock.yaml`,
`scripts/check.mjs` and `docs/PLAYBOOK.md` equal those of a project created from the starter on the same day. Run only
that case with `-t "added later"`; with `AOM_WEB_GAME_OUT` it writes `added-later.txt` (the commit, its message, the check
summary, the APK path and size).

A failure names the starter id, the phase (tools, create step, identify, deps, start), the command and the last 8 KiB of
output. When a tool version drifts, install the new version, run the test, then change the pin and the create command
together. Astro's creator looks up `github.com` and only works where name resolution works, as it does in the deps box.

## Verification status

The real create-and-start test (`AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts`) has not been run for this change. It needs network access, the deps box and the pinned tools on one machine.

- Commands taken from the verified design list: Next.js, Vite and React, SvelteKit, Expo, Django, FastAPI.
- Astro needs real DNS for its creator, so it only passes in the deps box.
- Rails, Laravel, .NET web API and Go are unverified. Their tool pins (ruby, bundler, php, composer, dotnet, go, laravel/laravel, python) are placeholders: run the real test, then set the pins and commands to what passes.
- The .NET `dotnet new globaljson --sdk-version` step and the Go `go mod edit -go=` step from the design were left out: the SDK and Go versions are pinned through the tool pins, so the extra steps were not needed.
