# GWP-243 (2.0 B1): Stack catalogue — design

## 1. Question

Build one shared, typed list of twelve starters (Next.js, Astro, Vite + React, SvelteKit, Expo, Django, FastAPI, Rails,
Laravel, .NET, Go, Empty repository) that the server, web app and runner all import. Each entry must hold verified,
exactly pinned create and start steps. Decide how the catalogue relates to what the runner already has: the toolchain
`StackSpec`/`STACKS` (`apps/runner/src/toolchain/types.ts`, `stacks.ts`), detection (`detect.ts`), `DetectedStack`
(`packages/shared/src/cloud/devcontainer.ts`) and the tool pins (`toolchain/pins.ts`).

## 2. Findings

### 2.1 What the runner has today

- `STACKS` (stacks.ts) is a list of **runtime** stacks: `node`, `python`, `ruby`, `php`, `dotnet`, `go`, `docker`, … Each
  has a code `detect(repo)`, the tool ids it needs (keys of `TOOLS`) and the dependency install steps (`deps`: `npm
  install`, `uv sync`, `bundle install`, `composer install`, `dotnet restore`, `go mod download`). It knows nothing about
  frameworks (it cannot tell Next.js from Vite).
- `TOOLS` (stacks.ts) holds checks and install recipes per tool id (`node`, `node-pnpm`, `python`, `python-uv`, `go`,
  `ruby`, `bundler`, `php`, `composer`, `dotnet-sdk`, …). Only some have a user-space install (`userInstall`): Node,
  Python (via uv), uv, Go, .NET, JDK. **Ruby, Bundler, PHP and Composer have none** (advice only).
- User-space installs are not exact: Node picks the newest release of the pinned major that meets the pin; Python installs
  `3.<minor>` (newest patch). Exact install with checksums is B2's job (GWP-242, "one manager with pinned versions").
- `pins.ts` pins the installer downloads (uv 0.13.9, Bun, Maven, Gradle, Android, Playwright). Different purpose:
  what the runner downloads, not what a starter was verified with. The only overlap is uv.
- `DetectedStack` (shared) is `{ id, params }` of runtime stack ids, used only to build a `devcontainer.json`.
- The runner's **deps box** (`box/tool-box.ts`, `depsBoxPlan` + `toolBoxExecutor`) runs a project's own install steps:
  bubblewrap, `--share-net`, the resolver file bound (DNS works), tool folders read-only, the project folder writable.
  This is where B5 will create a starter on the user's computer, so it is where the test must create them too.
- Ledger (GWP-238 decision): B1 entries need **declarative identify rules** (files and package names per manifest, plus
  the runtime stack id) so the runner recognises Next.js/Django with no per-framework code. B6 builds on that.

### 2.2 Design inputs (vault `projects/gwp/docs`, since docs/design/v2 has not landed)

- GW2-04 assigns B1 the boards `np-03` and `w-14`. Both are **other cards' screens** (np-03 is the plan screen, B4;
  w-14 is the project "Stack and tools" tab, its own D-card that depends on B1). B1 supplies their data only.
  **No screen is built in B1**, so no empty, waiting or failed state is drawn for it.
- Screen words for the four drawn starters come from np-03 and the prototype's `STACKS` constant; the other eight names
  come from the prototype's `MORE_STACKS` list: `Vite + React`, `SvelteKit`, `FastAPI`, `Rails`, `Laravel`, `.NET`,
  `Go`, `Empty repository` (Flutter is in that list but not in B1's twelve).
- The np-03 "why" texts are written for the sample booking site ("Bookings need pages, sign-in…"). The catalogue is
  generic, so the plan-specific half belongs to Ada's reason in B4. Section 6 gives the catalogue text; sentences taken
  word for word from the screens are marked.
- The design notes' list is only the prototype: `npx create-next-app@latest … --yes`, `npm create astro@latest … --template
  minimal --yes`, `django-admin startproject …`, `npx create-expo-app@latest … --yes`. None of these is pinned. Two are
  not enough on their own: Django has no dependency file, and Astro fails in an agent sandbox (see below).

### 2.3 Verified in the sandbox on 2026-12-16 (stdin closed with `< /dev/null`)

| Starter | Command run | Result |
| --- | --- | --- |
| Next.js | `npx --yes create-next-app@16.5.2 next-demo --yes --ts --eslint --tailwind --app --src-dir --no-turbopack --import-alias "@/*" --use-npm --skip-install --disable-git`, then `npm install`, `next dev -p 3101` | created, no prompt; `next 16.5.2`, `react 19.3.1` written exactly; HTTP 200 on `/` after 2 s. `fonts.googleapis.com` is blocked; the page still returns 200 (font fallback). |
| Vite + React | `npm create --yes vite@9.4.1 -- vite-demo --template react-ts --no-interactive` | created, no prompt, no install |
| SvelteKit | `npx --yes sv@1.10.0 create svelte-demo --template minimal --types ts --no-add-ons --no-install` | created, no prompt. **SvelteKit 3 writes no `svelte.config.js`** (config is in `vite.config.ts`): identify must use the `@sveltejs/kit` dependency |
| Expo | `npx --yes create-expo-app@5.0.0 expo-demo --template blank-typescript --no-install` | created, no prompt; `expo ~58.1.3`, `react-native 0.88.2` |
| Astro | `npm create --yes astro@5.3.3 -- astro-demo --template minimal --no-install --no-git --skip-houston --yes` | **fails in an agent shell**: create-astro does `dns.lookup("github.com")` and aborts with "Unable to connect to the internet". The agent shell has no DNS (only the HTTP proxy); `codeload.github.com` itself answers 200 through the proxy. Inside the runner's deps box DNS works, so it is expected to pass there (builder verifies). |
| Django | `uv init --bare --vcs none --python 3.x --no-workspace`, `uv add django==6.1.4`, `uv run --no-sync django-admin startproject config .`, then `uv run python manage.py runserver 127.0.0.1:8123 --noreload` | created; `pyproject.toml` with `django==6.1.4` and `uv.lock`; HTTP 200 on `/` after 2 s (run on the system Python 3.14 because uv's Python downloads are blocked here) |
| FastAPI | `uvx fastapi-new@0.0.10 fa2 --python 3.x`, then `uv run fastapi dev --port 8124` | created (`main.py`, `pyproject.toml`, `uv.lock`, `.venv`); HTTP 200 on `/` after 3 s. fastapi-new writes `fastapi[standard]>=0.168.1` (a range): add `uv add "fastapi[standard]==0.168.1"` as a second step. `uv init --app` alone writes a package layout with no `main.py`, so it is not a runnable starter. |
| Rails, Laravel, .NET, Go | not run | Ruby, PHP, Composer, .NET and Go are not installed in this sandbox, and `go.dev`, `repo.packagist.org`, `builds.dotnet.microsoft.com` and `nodejs.org` are blocked. `rubygems.org` and `pypi.org` are reachable. |

Latest versions read from the registries the same day (exact pins for the builder to verify): create-next-app/next
16.5.2, create-astro 5.3.3 / astro 7.5.2, create-vite 9.4.1 / vite 8.4.4, sv 1.10.0 / @sveltejs/kit 3.5.3,
create-expo-app 5.0.0 / expo 58.1.3, react 19.3.1, django 6.1.4, fastapi 0.168.1, fastapi-new 0.0.10, rails 8.1.4.1,
uv 0.13.16 (pins.ts has 0.13.9), Node in this sandbox 22.23.5, Python here 3.14.4. Laravel, .NET and Go versions could
not be read (blocked hosts).

Hosts the real test needs that were blocked in this shell: `nodejs.org`, `go.dev` (+ `dl.google.com`,
`proxy.golang.org`, `sum.golang.org`), `repo.packagist.org` (+ `packagist.org`, `getcomposer.org`, `api.github.com`,
`codeload.github.com` for dist zips), `builds.dotnet.microsoft.com` (+ `api.nuget.org`), `releases.astral.sh` and
`release-assets.githubusercontent.com` (uv's Python builds), `fonts.googleapis.com` (non-fatal). Reached:
`registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `rubygems.org`, `codeload.github.com`.

## 3. Options

**A. Catalogue replaces StackSpec/STACKS.** One structure for detection, tools and starters. Rejected: STACKS also
detects repositories that no starter makes (MAUI, Android, Maven, Rust, Docker), carries code-level detection with
version parameters, and drives the dependency installs and tool recipes. Replacing it would rewrite working detection
and risk the old way (requirement: "existing toolchain detection behaves as before").

**B. Catalogue feeds the runner, one level above STACKS (recommended).** A starter is a framework on a runtime. The
catalogue holds framework facts (identify rules, create, start, the verified tool pins, screen words). It references the
runner by id only: each tool by its `TOOLS` id, each starter by the `STACKS` id of its runtime. The runner keeps
detection, tool recipes and dependency installs. Tests tie the two together (every referenced id exists; every created
starter is detected as its runtime). Nothing in today's behaviour changes.

**C. Catalogue in the runner only.** Rejected by requirement 1 (server and web need the same list).

## 4. Recommendation and design

### 4.1 Decisions

1. **Feed, not replace.** `STACKS`, `TOOLS`, `detectStacks`, `scanRepoFiles`, `DetectedStack` and `pins.ts` keep their
   behaviour. The catalogue adds framework-level identification on top.
2. **Declarative identify rules** in shared, matched by a pure function in shared over the same view shape as the
   runner's `RepoView` (`{ files, read }`). The runner wraps it as `identifyStarters(repo)` in `detect.ts`. B6 uses it.
3. **Create is a list of argv steps (no shell)**, so it runs the same on Windows, Linux and macOS and nothing is parsed
   by a shell. A `write` step exists for stacks with no scaffolder that writes a runnable app (Go). The human-readable
   command (np-06 shows it) is derived from the steps by one function, never stored twice.
4. **Create only scaffolds; dependencies are installed by the runner's existing `StackSpec.deps`** of the detected
   runtime (`npm install`, `uv sync`, `bundle install`, `composer install`, `dotnet restore`, `go mod download`). This
   reuses the runner path B5 will use, and proves that the created project is detected by today's detection. Scaffold
   flags therefore skip installs (`--skip-install`, `--no-install`) where the creator offers it. Exceptions where the
   creator installs anyway (uv add, Laravel create-project, rails new) are fine: the deps step is idempotent.
5. **Node starters use npm**, not pnpm (prototype w-14 lists pnpm). npm ships with Node, so there is one tool less,
   and the runner's detection already picks npm when there is no other lockfile. Note this in the card thread.
6. **Tool pins are exact and are what the starter was verified with.** Installing exactly that version is B2's job
   (GWP-242). Where the catalogue and `pins.ts` both name a tool (uv), a runner test asserts they are equal. B2 merges the two.
7. **The real test runs the create steps in the runner's deps box** (`toolBoxExecutor(realExecutor, depsBoxPlan(...))`),
   not in the agent's shell: that is where B5 creates starters, and only there DNS works (Astro). It is gated by an
   environment variable and run by DevOps on the workstation (see 4.5).
8. **No UI in B1.** np-03 and w-14 belong to B4 and the project-page card; they read this list.

### 4.2 Files

| File | Change |
| --- | --- |
| `packages/shared/src/stacks/catalogue.ts` (new) | zod schemas, types, `STARTERS` constant (twelve, in order), `STARTER_IDS` |
| `packages/shared/src/stacks/identify.ts` (new) | `matchStarters(view)`, `starterMatches(entry, view)`, glob helper |
| `packages/shared/src/stacks/command.ts` (new) | `fillStep(step, { name, port })`, `commandText(steps)` (display), `isExactVersion(v)` |
| `packages/shared/src/stacks/index.ts` (new) + `packages/shared/src/index.ts` | `export * from './stacks/index.ts'` |
| `packages/shared/test/stack-catalogue.test.ts` (new) | unit tests (4.6) |
| `apps/runner/src/toolchain/detect.ts` | add `identifyStarters(repo: RepoView)` (wraps `matchStarters`); `detectStacks` unchanged |
| `apps/runner/src/toolchain/starter-run.ts` (new) | `createStarter`, `installStarterDeps`, `startStarter` + `waitReady`, `stopStarter`: used by the real test now and by B5/B7 later |
| `apps/runner/test/stack-catalogue-runner.test.ts` (new) | unit tests tying catalogue to `TOOLS`/`STACKS`, fixture identification (4.6) |
| `apps/runner/test/starters-real.test.ts` (new) | the sandbox create-and-start test, gated (4.5) |
| `docs/STACK-CATALOGUE.md` (new) + link from `docs/RUNNER.md` "Stack tools" (line ~876) | fields, adding a starter, re-verifying |

Do not touch `stacks.ts` behaviour, `devcontainer.ts`, `prepare-worktree.ts`, `ensure.ts`, `pins.ts`, installer,
SSH or hiring code.

### 4.3 Data model (`packages/shared/src/stacks/catalogue.ts`)

```ts
import { z } from 'zod';

/** Exact versions only: 1.2.3 or 1.2.3.4 (Rails). No ranges, ^, ~, x, *, latest, tags. */
export const EXACT_VERSION = /^\d+\.\d+\.\d+(\.\d+)?$/;
export const exactVersion = z.string().regex(EXACT_VERSION, 'exact version (x.y.z) required');

export const STARTER_IDS = ['nextjs', 'astro', 'vite-react', 'sveltekit', 'expo', 'django', 'fastapi',
  'rails', 'laravel', 'dotnet-webapi', 'go', 'empty'] as const;
export const starterIdSchema = z.enum(STARTER_IDS);

/** A tool the starter needs: `tool` is a runner TOOLS id (checked by a runner test). */
export const starterToolSchema = z.object({
  tool: z.string().min(1),          // 'node' | 'python' | 'python-uv' | 'ruby' | 'bundler' | 'php' | 'composer' | 'dotnet-sdk' | 'go'
  name: z.string().min(1),          // shown: 'Node.js'
  version: exactVersion,
});

/** Placeholders in argv/env/paths: {name} project folder name, {port} the port chosen by the caller. */
export const createStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), argv: z.array(z.string().min(1)).min(1),
    cwd: z.enum(['parent', 'project']),          // parent: the folder that will contain {name}
    env: z.record(z.string(), z.string()).optional() }),
  z.object({ kind: z.literal('write'), path: z.string().min(1), text: z.string().min(1) }),  // relative to the project
]);

/** Every package version the create steps pin; a test checks each appears in the argv and is exact. */
export const pinnedPackageSchema = z.object({ package: z.string().min(1), version: exactVersion });

export const identifyRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), pattern: z.string().min(1) }),                    // 'manage.py', 'next.config.*', '*.csproj'
  z.object({ kind: z.literal('contains'), pattern: z.string().min(1), text: z.string().min(1) }), // '*.csproj' has 'Microsoft.NET.Sdk.Web'
  z.object({ kind: z.literal('dependency'),
    manifest: z.enum(['package.json', 'pyproject.toml', 'Gemfile', 'composer.json', 'go.mod']),
    name: z.string().min(1) }),                                                          // package.json has 'next'
  z.object({ kind: z.literal('empty') }),                                               // no files at all (besides .git)
]);

export const startSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('http'), argv: z.array(z.string().min(1)).min(1),
    env: z.record(z.string(), z.string()).optional(),
    defaultPort: z.number().int().min(1024).max(65535),
    path: z.string().startsWith('/'), status: z.literal(200),
    readyWithinSec: z.number().int().positive() }),
  z.object({ kind: z.literal('process'), argv: z.array(z.string().min(1)).min(1),
    env: z.record(z.string(), z.string()).optional(), aliveSec: z.number().int().positive() }),
  z.object({ kind: z.literal('none'), reason: z.string().min(1) }),                    // empty repository
]);

export const starterSchema = z.object({
  id: starterIdSchema,
  name: z.string().min(1), tag: z.string().min(1), why: z.string().min(1), whenNot: z.string().min(1),
  parts: z.array(z.string().min(1)).min(1),
  tools: z.array(starterToolSchema),                 // empty only for 'empty' (superRefine)
  create: z.object({ steps: z.array(createStepSchema).min(1), pins: z.array(pinnedPackageSchema) }),
  identify: z.object({ runtime: z.string().min(1).nullable(),   // runner STACKS id ('node', 'python', ...); null for empty
    allOf: z.array(identifyRuleSchema).min(1) }),
  start: startSchema,
}).superRefine(/* tools.length === 0 iff id === 'empty'; start.kind === 'none' iff id === 'empty';
                  an http start uses {port} in argv or env */);

export type Starter = z.infer<typeof starterSchema>;
export const STARTERS: readonly Starter[] = [/* twelve entries, order of STARTER_IDS */];
export const starterById = (id: StarterId): Starter => ...;
```

Matching (`identify.ts`): `starterMatches(s, view)` is true when every rule in `allOf` holds. Globs match a file at
the root or at depth ≤ 3 (same depth as `scanRepoFiles`), `*` never crosses `/`. `dependency` reads the manifest at
the root: package.json `dependencies` + `devDependencies` keys; pyproject `[project] dependencies` names (strip
extras/specifiers, normalise `_`/`-`/case); Gemfile `gem "<name>"`; composer.json `require` keys; go.mod `require`
paths. `empty` holds when `view.files` is empty. `matchStarters(view)` returns the ids that match, in catalogue
order. No per-framework code.

### 4.4 The twelve entries (proposed; the builder verifies every step and pin)

Tool versions: Node `22.23.5` (verified here), Python `3.13.<patch>` (prototype says 3.13; pin the patch that
`uv python install 3.13` gives on the day), uv = `UV_VERSION` in pins.ts (`0.13.9`), others: the current stable patch
read on the day of verification. Placeholders: `{name}`, `{port}`.

| id | create steps (cwd) | pins | identify (`runtime`; allOf) | start |
| --- | --- | --- | --- | --- |
| `nextjs` | `npx --yes create-next-app@16.5.2 {name} --yes --ts --eslint --tailwind --app --src-dir --no-turbopack --import-alias @/* --use-npm --skip-install --disable-git` (parent) **verified** | create-next-app 16.5.2 | node; dep `next`, file `next.config.*` | http `npx next dev -p {port} -H 127.0.0.1`, `/`, 200, 120 s **verified** |
| `astro` | `npm create --yes astro@5.3.3 -- {name} --template minimal --no-install --no-git --skip-houston --yes` (parent) — fails without DNS | create-astro 5.3.3 | node; dep `astro`, file `astro.config.*` | http `npx astro dev --port {port} --host 127.0.0.1`, `/` |
| `vite-react` | `npm create --yes vite@9.4.1 -- {name} --template react-ts --no-interactive` (parent) **verified** | create-vite 9.4.1 | node; dep `vite`, dep `@vitejs/plugin-react` | http `npx vite --port {port} --strictPort --host 127.0.0.1`, `/` |
| `sveltekit` | `npx --yes sv@1.10.0 create {name} --template minimal --types ts --no-add-ons --no-install` (parent) **verified** | sv 1.10.0 | node; dep `@sveltejs/kit` | http `npx vite dev --port {port} --strictPort --host 127.0.0.1`, `/` |
| `expo` | `npx --yes create-expo-app@5.0.0 {name} --template blank-typescript --no-install` (parent) **verified** | create-expo-app 5.0.0 | node; dep `expo`, file `app.json` | http `npx expo start --port {port}` env `CI=1`, `/status` (Metro answers `packager-status:running`), 200 |
| `django` | `uv init --bare --vcs none --python <py> --no-workspace --author-from none` (project, folder made first), `uv add django==6.1.4`, `uv run --no-sync django-admin startproject config .` **verified** | django 6.1.4 | python; file `manage.py`, dep `django` (pyproject) | http `uv run python manage.py runserver 127.0.0.1:{port} --noreload`, `/` **verified** |
| `fastapi` | `uvx fastapi-new@0.0.10 {name} --python <py>` (parent), `uv add fastapi[standard]==0.168.1` (project) **verified (first step)** | fastapi-new 0.0.10, fastapi 0.168.1 | python; file `main.py`, dep `fastapi` | http `uv run fastapi dev --host 127.0.0.1 --port {port}`, `/` **verified** |
| `rails` | `gem exec -g rails -v 8.1.4.1 rails new {name} --skip-git --skip-docker --skip-kamal --skip-thruster --skip-ci --skip-test` (parent) — or `gem install rails -v 8.1.4.1 --no-document` into a box-local `GEM_HOME` first; builder picks the one that runs in the deps box | rails 8.1.4.1 | ruby; file `config/application.rb`, dep `rails` (Gemfile) | http `bin/rails server -b 127.0.0.1 -p {port}`, `/up` (Rails health route), 200 |
| `laravel` | `composer create-project laravel/laravel={ver} {name} --no-interaction --prefer-dist` (parent) | laravel/laravel {ver} | php; file `artisan`, dep `laravel/framework` (composer.json) | http `php artisan serve --host=127.0.0.1 --port={port}`, `/up` (Laravel health route) |
| `dotnet-webapi` | `dotnet new webapi -o {name} --framework net10.0 --no-restore` (parent), `dotnet new globaljson --sdk-version {sdk} --roll-forward latestFeature` (project) | .NET SDK {sdk} | dotnet; contains `*.csproj` `Microsoft.NET.Sdk.Web` | http `dotnet run --urls http://127.0.0.1:{port}`, `/weatherforecast` (template endpoint), 200, 180 s |
| `go` | `go mod init example.com/{name}` (project, folder made first), write `main.go` (net/http, `/` returns 200 "ok", listens on `127.0.0.1:$PORT`); write sets `go {major.minor}` via `go mod edit -go={ver}` | go {ver} | go; file `go.mod`, file `main.go` | http `go run .` env `PORT={port}`, `/` |
| `empty` | `git init --initial-branch=main {name}` (parent) | — | null; `empty` | none: "Nothing to start: the repository is empty." |

Folder creation: for steps with `cwd: 'project'` as the first step, the runner creates the empty `{name}` folder
first (`createStarter` does `mkdir`). Commands that refuse a non-empty folder (create-next-app, sv, vite) run with
`cwd: 'parent'`.

Cross-identification check (no other starter matches): Next.js has react but no `vite`/`@vitejs/plugin-react`; Expo
has react but no vite; SvelteKit has vite but no `@vitejs/plugin-react`; Astro is the only one with `astro`; FastAPI
has no `manage.py`; Django has no `fastapi`; Go/Rails/Laravel/.NET each have a unique manifest. If a real create
breaks this (e.g. a template starts shipping another starter's dependency), add a rule; do not add `noneOf`.

### 4.5 The real create-and-start test (`apps/runner/test/starters-real.test.ts`)

- `describe.skipIf(process.env.AOM_STARTERS_REAL !== '1' || !bwrapOk)`; `it.each(STARTERS)('$id', …)`, run
  **sequentially** (`describe.sequential`), timeout 20 min per starter. Each test name is the starter id, so the
  report lists pass/fail per id.
- Per starter, in a fresh `tmp()` folder:
  1. **Tools**: for each `tools[]` entry run the runner's `TOOLS[tool].checks` with the agent `PATH` from the
     `ToolchainRegistry` (`agentPath`) and compare the found version with the pin **exactly**. Mismatch or missing →
     fail with `"<id>: tool <name> <pin> not found (found <x>)"`. Tools are installed and registered by DevOps before
     the run (`aom toolchain add`); the test does not install.
  2. **Create**: `createStarter(entry, parent, name, exec)` runs each step through `toolBoxExecutor(realExecutor,
     depsBoxPlan(roots, parentDir, boxHome))` with **stdin ignored** (`stdio: ['ignore', 'pipe', 'pipe']`, no TTY),
     a 10-minute timeout per step, and `CI` **not** set unless the step's `env` sets it. A step that exceeds the
     timeout is reported as "waited for input or hung".
  3. **Identify**: `identifyStarters(viewOf(dir))` must equal `[entry.id]` (proves the files are there **and** no
     other starter claims the project), and `detectStacks(viewOf(dir))` must include `identify.runtime`.
  4. **Deps**: the detected runtime's `StackSpec.deps` steps, in the same box.
  5. **Start**: pick a free port, spawn `start.argv` (detached, own process group), poll `http://127.0.0.1:{port}{path}`
     every second until status 200 or `readyWithinSec`; `process` kind: still alive after `aliveSec`; `none`: assert
     `.git` exists and `git -C dir ls-files` is empty and the folder holds only `.git`.
  6. **Stop and clean up** in `finally`: kill the process group (SIGTERM, then SIGKILL after 5 s), remove the folder.
- Failure message: `"<id>: <phase> failed\n$ <commandText>\n<last 8 KiB of stdout+stderr>"` (phase = tools, create
  step n, identify, deps, start).
- The builder cannot run it in an agent shell (no DNS, several hosts blocked, Ruby/PHP/.NET/Go missing). Ask DevOps
  (`aom devops`) to install and register the pinned tools, allow the hosts in 2.3, and run
  `AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts` on the workstation.
  Put the per-starter result in the card thread. If the deps box cannot start from inside the test runner where it
  runs, DevOps runs it outside the agent sandbox; do not drop or fake a starter.

### 4.6 Unit tests

`packages/shared/test/stack-catalogue.test.ts`:
- every entry parses with `starterSchema`; `STARTERS.map(s => s.id)` equals `STARTER_IDS` (twelve, in order); ids unique.
- name, tag, why, whenNot, every part non-empty after trim; `tools` empty only for `empty`.
- every tool version and every `create.pins[].version` passes `EXACT_VERSION`; a table of bad values (`^1.2.3`,
  `~1.2`, `1.x`, `1.2.x`, `*`, `latest`, `>=1.2.3`, `22`, `''`) is rejected by the schema.
- no argv token contains `@latest`, `@next`, `^`, `~`, `>=`; every `pins[]` entry appears in some argv as
  `<package>@<version>`, `<package>==<version>`, `<package>=<version>` or `-v <version>`.
- every `http` start uses `{port}`; `commandText` of the Next.js entry is the expected string.
- `matchStarters` on an in-memory view for each starter (minimal fixture files: e.g. `package.json` with `next` +
  `next.config.ts`) returns exactly that id; an empty view returns `['empty']`; a view with only a README returns `[]`.

`apps/runner/test/stack-catalogue-runner.test.ts`:
- every `tools[].tool` is a key of `TOOLS`; every non-null `identify.runtime` is an id in `STACKS`.
- the `python-uv` pin equals `UV_VERSION`.
- for each fixture, `identifyStarters(view)` = `[id]` and `detectStacks(view)` includes the runtime.

Existing suites that must stay green: `toolchain-detect`, `toolchain-ensure`, `toolchain-registry`, `tool-pin-lib*`,
`prepare-worktree` and the whole shared suite.

### 4.7 User-facing text (proposal; "verbatim" = word for word from np-03 / prototype)

| id | name | tag | why | whenNot | parts |
| --- | --- | --- | --- | --- | --- |
| nextjs | Next.js web app (verbatim) | Website with accounts, payments and a database (verbatim) | Pages, sign-in, payments and a database in one app. This is the most common way to build that, so your agents make fewer mistakes with it. (second sentence verbatim) | A site that is mostly pages needs less than this. | Next.js 16 · TypeScript (verbatim); Web pages and server in one app; No database yet |
| astro | Astro site (verbatim) | Fast content site, little logic (verbatim) | Best when the site is mostly pages and a contact form. (verbatim) | Sites with sign-in, bookings or payments outgrow it. | Astro 7 (prototype: Astro 5); Markdown content (verbatim); No database (verbatim) |
| vite-react | Vite + React (prototype list) | Web app that runs in the browser | Fast to start for an app that lives on one page and talks to an API you already have. | You need pages that search engines find, or your own server and database. | Vite 8 · React 19 · TypeScript; Browser app only; No database |
| sveltekit | SvelteKit (prototype list) | Web app with less code | Pages and server in one app, with less code to read than most. | Your team already knows React, or you want the most common choice. | SvelteKit 3 · TypeScript; Web pages and server in one app; No database yet |
| expo | Phone app (Expo) (verbatim) | iPhone and Android from one codebase (verbatim) | Choose this when customers should install an app. (verbatim) | A website reaches people faster. (verbatim, from the np-03 sentence) | Expo · React Native (verbatim); TypeScript (verbatim) |
| django | Django web app (verbatim) | Python, built-in admin screens (verbatim) | A good fit if you or your team know Python. Comes with staff admin screens for free. (verbatim) | You want one language for the pages and the server; a JavaScript stack does that. | Django 6 · Python 3.13 (prototype: Django 5); SQLite database for a start |
| fastapi | FastAPI (prototype list) | Python API, no pages | Best when other apps or a phone app call your service and you like Python. | You need pages people visit; it has none. | FastAPI · Python 3.13; API only; No database yet |
| rails | Rails (prototype list) | Ruby web app, many choices made for you | A good fit if you or your team know Ruby. Pages, database and background jobs come with it. | Nobody on your side knows Ruby. | Rails 8 · Ruby; SQLite database for a start |
| laravel | Laravel (prototype list) | PHP web app, many choices made for you | A good fit if you or your team know PHP, or your host only runs PHP. | Nobody on your side knows PHP. | Laravel 12 · PHP; SQLite database for a start |
| dotnet-webapi | .NET (prototype list) | C# web API | A good fit if your company already uses Microsoft tools or C#. | You need pages people visit; this starter is an API only. | .NET 10 · C#; API only; No database yet |
| go | Go (prototype list) | Small, fast server | Best for a small service that must start fast and use little memory. | You want pages, sign-in and admin screens ready-made. | Go · one small server; No database |
| empty | Empty repository (prototype list) | Start from nothing | You know what you want and will set it up yourself, or the team will. | You want something running today; pick a starter instead. | Nothing yet |

The non-verbatim lines are new words (no board draws them). Keep all text in `catalogue.ts` so the owner can change
it in one file. Version numbers in `parts` must follow the verified pins (Astro 7 and Django 6 differ from the
prototype; listed for the card thread).

## 5. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| shared exports one schema and twelve starters in order | 4.2, 4.3 (`STARTER_IDS`, `STARTERS`, index export); unit test 4.6 |
| every entry passes zod, fields non-empty (except empty's tools), unique ids, unit test | `starterSchema` + superRefine; 4.6 |
| no unpinned tool version; unit test fails on any | `exactVersion`, bad-value table, argv token check (4.6) |
| no create command waits for input | argv flags (4.4), stdin ignored + per-step timeout in the real test (4.5 step 2) |
| real test creates and starts all twelve, failure names id and output | 4.5 (`it.each` by id, message format) |
| identify files present; another starter's project not identified as this one | 4.5 step 3 (`identifyStarters` = `[id]`) + fixtures (4.6) |
| differences from design notes in the card thread | 2.3, 4.4, 4.7 (posted by the architect; builder adds what the real run changes) |
| user-facing words match spec s4 / np-03 / w-14 | 4.7 (verbatim where drawn) |
| old way keeps working, existing suites pass | 4.1 decision 1; no change to STACKS/TOOLS/installer/SSH/hiring; suites listed in 4.6 |
| docs: fields, adding a starter, re-running verification | `docs/STACK-CATALOGUE.md`, linked from RUNNER.md "Stack tools" |

## 6. Risks and traps

- **DNS in agent shells**: Astro's creator needs a real DNS lookup; only the deps box has it. Never "fix" this by
  skipping Astro or faking its files.
- **npx prompts**: always `npx --yes` / `npm create --yes`; without it npm may ask to install the package.
- **Ranges the creators write** (`^`, `~` in generated package.json, `>=` from fastapi-new): the starter's lockfile pins
  them after the deps step; the catalogue pins only what it runs. FastAPI gets an explicit `uv add ...==` step.
- **uv writes the git identity** into `pyproject.toml` authors (`uv init`): pass `--author-from none`.
- **SvelteKit 3 has no svelte.config.js**: identify by dependency.
- **Exact tool versions drift**: the real test fails on any difference; the fix is to re-verify and bump the pin (docs).
- **Runtime**: the real test may take 30–60 minutes (installs). It is opt-in and never part of `pnpm test`.
- **Ports**: start on `127.0.0.1` and a free port picked by the test; never a fixed port.
- **Process cleanup**: dev servers spawn children (Next, Metro, Rails); kill the process group.

## 7. Notes for the card thread (no backlog items)

- Prototype/design-notes commands are all `@latest` and not pinned; catalogue pins them (4.4).
- Astro: version 7 (prototype "Astro 5"); create fails without DNS (agent shells).
- Django: 6.1 (prototype "Django 5"); create needs `uv init` + `uv add` so the project has a dependency file.
- Next.js/Astro/Expo: npm instead of pnpm (decision 5).
- FastAPI: `fastapi-new` plus an exact `uv add`.
- Rails, Laravel, .NET, Go: not runnable in the architect's shell; the builder/DevOps run verifies and records them.
